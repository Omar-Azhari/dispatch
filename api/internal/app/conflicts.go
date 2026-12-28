package app

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/domain"
)

type Conflict struct {
	ID              string     `json:"id"`
	OrderID         string     `json:"order_id"`
	OrderReference  string     `json:"order_reference"`
	DriverID        string     `json:"driver_id"`
	DriverName      string     `json:"driver_name"`
	ClientEventID   string     `json:"client_event_id"`
	AttemptedStatus string     `json:"attempted_status"`
	ServerStatus    string     `json:"server_status"`
	CurrentStatus   string     `json:"current_status"`
	Reason          string     `json:"reason"`
	OccurredAt      time.Time  `json:"occurred_at"`
	DetectedAt      time.Time  `json:"detected_at"`
	DriverAckAt     *time.Time `json:"driver_ack_at"`
	DriverNote      *string    `json:"driver_note"`
	ResolvedAt      *time.Time `json:"resolved_at"`
	ResolvedBy      *string    `json:"resolved_by"`
	Resolution      *string    `json:"resolution"`
	CanApply        bool       `json:"can_apply"`
}

// listConflicts lists conflicts in a workspace. extra is appended to the WHERE clause and may use
// $2.. for args.
func (s *Service) listConflicts(ctx context.Context, q querier, workspaceID, extra string, args ...any) ([]Conflict, error) {
	all := append([]any{workspaceID}, args...)
	rows, err := q.Query(ctx, `SELECT c.id, c.order_id, o.reference, c.driver_id, d.display_name, c.client_event_id, c.attempted_status,
			c.server_status, o.status, c.reason, c.occurred_at, c.detected_at, c.driver_ack_at, c.driver_note, c.resolved_at, u.display_name, c.resolution
		FROM sync_conflicts c JOIN orders o ON o.id = c.order_id JOIN drivers d ON d.id = c.driver_id LEFT JOIN users u ON u.id = c.resolved_by
		WHERE c.workspace_id = $1 `+extra+` ORDER BY c.detected_at DESC LIMIT 200`, all...)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Conflict, error) {
		var c Conflict
		err := r.Scan(&c.ID, &c.OrderID, &c.OrderReference, &c.DriverID, &c.DriverName, &c.ClientEventID, &c.AttemptedStatus,
			&c.ServerStatus, &c.CurrentStatus, &c.Reason, &c.OccurredAt, &c.DetectedAt, &c.DriverAckAt, &c.DriverNote, &c.ResolvedAt, &c.ResolvedBy, &c.Resolution)
		cur, _ := domain.ParseStatus(c.CurrentStatus)
		c.CanApply = c.ResolvedAt == nil && (c.AttemptedStatus == "delivered" || c.AttemptedStatus == "failed") &&
			(cur == domain.StatusCancelled || cur.Active() || cur == domain.StatusPending)
		return c, err
	})
	if out == nil {
		out = []Conflict{}
	}
	return out, err
}

func (s *Service) ListConflicts(ctx context.Context, p Principal, open bool) ([]Conflict, error) {
	if !p.CanRead() {
		return nil, apperr.Forbidden("Not allowed.")
	}
	if open {
		return s.listConflicts(ctx, s.DB, p.WorkspaceID, "AND c.resolved_at IS NULL")
	}
	return s.listConflicts(ctx, s.DB, p.WorkspaceID, "")
}

// AckConflict records that the driver has reviewed a conflict on their device, with an optional
// note for dispatch. It does not change the order.
func (s *Service) AckConflict(ctx context.Context, p Principal, id, note string) (Conflict, error) {
	if err := s.requireDriver(p); err != nil {
		return Conflict{}, err
	}
	if _, err := uuid.Parse(id); err != nil {
		return Conflict{}, apperr.NotFound("conflict")
	}
	note = strings.TrimSpace(note)
	if len(note) > 500 {
		return Conflict{}, apperr.Validation("Note is too long.", map[string]string{"note": "at most 500 characters"})
	}
	var out Conflict
	err := s.tx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE sync_conflicts SET driver_ack_at = COALESCE(driver_ack_at, now()), driver_note = COALESCE(NULLIF($4, ''), driver_note)
			WHERE workspace_id = $1 AND id = $2 AND driver_id = $3`, p.WorkspaceID, id, p.DriverID, note)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return apperr.NotFound("conflict")
		}
		cs, err := s.listConflicts(ctx, tx, p.WorkspaceID, "AND c.id = $2", id)
		if err != nil {
			return err
		}
		out = cs[0]
		if err := audit(ctx, tx, p, "conflict.acknowledged", "order", out.OrderID, fmt.Sprintf("%s reviewed the conflict on %s", p.DisplayName, out.OrderReference), nil, map[string]any{"note": note}); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "conflict.updated", out, emitOpts{Drivers: []string{p.DriverID}})
	})
	return out, err
}

type ResolveInput struct {
	Resolution string `json:"resolution"` // dismiss | apply_driver_action
	Note       string `json:"note"`
}

// ResolveConflict lets a dispatcher close a conflict. "dismiss" keeps the server state.
// "apply_driver_action" accepts the driver's offline outcome: the order is handed back to that
// driver and the attempted terminal status is applied with the time the driver recorded. Both are
// explicit, audited decisions; nothing is resolved automatically.
func (s *Service) ResolveConflict(ctx context.Context, p Principal, id string, in ResolveInput) (Conflict, error) {
	if !p.IsDispatcher() {
		return Conflict{}, apperr.Forbidden("Only dispatchers can resolve conflicts.")
	}
	if _, err := uuid.Parse(id); err != nil {
		return Conflict{}, apperr.NotFound("conflict")
	}
	if in.Resolution != "dismiss" && in.Resolution != "apply_driver_action" {
		return Conflict{}, apperr.Validation("Choose dismiss or apply_driver_action.", map[string]string{"resolution": in.Resolution})
	}
	in.Note = strings.TrimSpace(in.Note)
	if len(in.Note) > 500 {
		return Conflict{}, apperr.Validation("Note is too long.", map[string]string{"note": "at most 500 characters"})
	}
	var out Conflict
	err := s.tx(ctx, func(tx pgx.Tx) error {
		cs, err := s.listConflicts(ctx, tx, p.WorkspaceID, "AND c.id = $2", id)
		if err != nil {
			return err
		}
		if len(cs) == 0 {
			return apperr.NotFound("conflict")
		}
		c := cs[0]
		if c.ResolvedAt != nil {
			return apperr.Conflict("already_resolved", "This conflict was already resolved.")
		}
		var drivers []string
		var updated *Order
		if in.Resolution == "apply_driver_action" {
			if !c.CanApply {
				return apperr.Conflict("cannot_apply", "The driver's action can no longer be applied: the delivery is already closed by another outcome.")
			}
			before, err := s.getOrder(ctx, tx, p.WorkspaceID, c.OrderID, true)
			if err != nil {
				return err
			}
			set := `status = $3, assigned_driver_id = $4, version = version + 1, updated_at = now(), cancelled_at = NULL, cancel_reason = NULL`
			if c.AttemptedStatus == "delivered" {
				set += `, delivered_at = $5, arrived_at = COALESCE(arrived_at, $5)`
			} else {
				set += `, failed_at = $5, failure_reason = COALESCE(failure_reason, 'other'), failure_note = COALESCE(failure_note, 'Applied from offline conflict')`
			}
			if _, err := tx.Exec(ctx, `UPDATE orders SET `+set+` WHERE workspace_id = $1 AND id = $2`, p.WorkspaceID, c.OrderID, c.AttemptedStatus, c.DriverID, c.OccurredAt); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE assignments SET ended_at = now(), end_reason = 'conflict_resolution' WHERE workspace_id = $1 AND order_id = $2 AND ended_at IS NULL`,
				p.WorkspaceID, c.OrderID); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO assignments (workspace_id, order_id, driver_id, assigned_by, order_version, ended_at, end_reason)
				VALUES ($1, $2, $3, $4, $5, now(), $6)`, p.WorkspaceID, c.OrderID, c.DriverID, p.UserID, before.Version+1, c.AttemptedStatus); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, actor_user_id, actor_role, driver_id, kind, from_status, to_status, reason, note, occurred_at, source, order_version)
				VALUES ($1, $2, $3, $4, $5, 'conflict_applied', $6, $7, 'conflict_resolution', NULLIF($8, ''), $9, 'dashboard', $10)`,
				p.WorkspaceID, c.OrderID, p.UserID, p.Role, c.DriverID, before.Status, c.AttemptedStatus, in.Note, c.OccurredAt, before.Version+1); err != nil {
				return err
			}
			after, err := s.getOrder(ctx, tx, p.WorkspaceID, c.OrderID, false)
			if err != nil {
				return err
			}
			updated = &after
			drivers = driverIDs(before.AssignedDriver, after.AssignedDriver)
			if err := audit(ctx, tx, p, "order.conflict_applied", "order", c.OrderID,
				fmt.Sprintf("Applied %s's offline %s to %s (was %s)", c.DriverName, c.AttemptedStatus, c.OrderReference, strings.ReplaceAll(before.Status, "_", " ")), before, after); err != nil {
				return err
			}
			if before.AssignedDriver != nil && before.AssignedDriver.ID != c.DriverID {
				if err := enqueueNotification(ctx, tx, p.WorkspaceID, before.AssignedDriver.ID, c.OrderID, "unassignment", c.OrderReference+" was completed by another driver", "This delivery is no longer on your route."); err != nil {
					return err
				}
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE sync_conflicts SET resolved_at = now(), resolved_by = $3, resolution = $4 WHERE workspace_id = $1 AND id = $2`,
			p.WorkspaceID, id, p.UserID, strings.TrimSpace(in.Resolution+" "+in.Note)); err != nil {
			return err
		}
		if in.Resolution == "dismiss" {
			if err := audit(ctx, tx, p, "conflict.dismissed", "order", c.OrderID, fmt.Sprintf("Dismissed %s's offline %s on %s; server state kept", c.DriverName, c.AttemptedStatus, c.OrderReference), nil, map[string]string{"note": in.Note}); err != nil {
				return err
			}
		}
		cs, err = s.listConflicts(ctx, tx, p.WorkspaceID, "AND c.id = $2", id)
		if err != nil {
			return err
		}
		out = cs[0]
		if updated != nil {
			if err := emit(ctx, tx, p.WorkspaceID, "order.updated", *updated, emitOpts{Drivers: drivers}); err != nil {
				return err
			}
		}
		return emit(ctx, tx, p.WorkspaceID, "conflict.updated", out, emitOpts{Drivers: []string{c.DriverID}})
	})
	return out, err
}
