package app

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/domain"
)

type Shift struct {
	ID           string     `json:"id"`
	Status       string     `json:"status"`
	StartsAt     time.Time  `json:"starts_at"`
	EndsAt       time.Time  `json:"ends_at"`
	StartLabel   string     `json:"start_label"`
	StartLat     float64    `json:"start_lat"`
	StartLng     float64    `json:"start_lng"`
	LocationMode *string    `json:"location_mode"`
	ConsentAt    *time.Time `json:"location_consent_at"`
	StartedAt    *time.Time `json:"started_at"`
	EndedAt      *time.Time `json:"ended_at"`
}

const shiftColumns = `s.id, s.status, s.starts_at, s.ends_at, s.start_label, ST_Y(s.start_point::geometry), ST_X(s.start_point::geometry),
	s.location_mode, s.location_consent_at, s.started_at, s.ended_at`

func scanShift(row pgx.Row) (Shift, error) {
	var sh Shift
	err := row.Scan(&sh.ID, &sh.Status, &sh.StartsAt, &sh.EndsAt, &sh.StartLabel, &sh.StartLat, &sh.StartLng,
		&sh.LocationMode, &sh.ConsentAt, &sh.StartedAt, &sh.EndedAt)
	return sh, err
}

// currentShift returns the driver's active shift, otherwise the next scheduled shift that has
// not ended yet, otherwise nil.
func currentShift(ctx context.Context, q querier, workspaceID, driverID string, now time.Time) (*Shift, error) {
	sh, err := scanShift(q.QueryRow(ctx, `SELECT `+shiftColumns+` FROM shifts s
		WHERE s.workspace_id = $1 AND s.driver_id = $2 AND s.status IN ('active', 'scheduled') AND (s.status = 'active' OR s.ends_at > $3)
		ORDER BY (s.status = 'active') DESC, s.starts_at ASC LIMIT 1`, workspaceID, driverID, now))
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &sh, nil
}

type eligibility struct {
	Eligible bool   `json:"eligible"`
	Code     string `json:"code,omitempty"`
	Reason   string `json:"reason,omitempty"`
}

func checkEligibility(availability string, sh *Shift, w Window, loc *time.Location) eligibility {
	switch availability {
	case "off_duty":
		return eligibility{Code: "off_duty", Reason: "Off duty."}
	case "on_break":
		return eligibility{Code: "on_break", Reason: "On break."}
	}
	if sh == nil {
		return eligibility{Code: "no_shift", Reason: "No active or upcoming shift."}
	}
	if !w.Start.Before(sh.EndsAt) {
		return eligibility{Code: "shift_ends_before_window", Reason: fmt.Sprintf("Shift ends %s, before the window opens.", sh.EndsAt.In(loc).Format("15:04"))}
	}
	if !w.End.After(sh.StartsAt) {
		return eligibility{Code: "shift_starts_after_window", Reason: fmt.Sprintf("Shift starts %s, after the window closes.", sh.StartsAt.In(loc).Format("15:04"))}
	}
	return eligibility{Eligible: true}
}

type AssignInput struct {
	DriverID        string `json:"driver_id"`
	ExpectedVersion *int   `json:"expected_version"`
	Reason          string `json:"reason"`
}

// Assign assigns a pending order or reassigns an assigned/en-route one. The order row is locked
// and its version compared inside one transaction; the partial unique index on open assignments
// backs this up at the database level, so two dispatchers can never both win.
func (s *Service) Assign(ctx context.Context, p Principal, orderID string, in AssignInput) (Order, error) {
	if !p.IsDispatcher() {
		return Order{}, apperr.Forbidden("Only dispatchers can assign deliveries.")
	}
	if in.ExpectedVersion == nil {
		return Order{}, apperr.Validation("expected_version is required.", map[string]string{"expected_version": "required"})
	}
	if _, err := uuid.Parse(in.DriverID); err != nil {
		return Order{}, apperr.Validation("Choose a driver.", map[string]string{"driver_id": "must be a driver id"})
	}
	in.Reason = strings.TrimSpace(in.Reason)
	if len(in.Reason) > 300 {
		return Order{}, apperr.Validation("Reason is too long.", map[string]string{"reason": "at most 300 characters"})
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return Order{}, err
	}
	now := s.Now()
	var out Order
	err = s.tx(ctx, func(tx pgx.Tx) error {
		before, err := s.getOrder(ctx, tx, p.WorkspaceID, orderID, true)
		if err != nil {
			return err
		}
		if err := checkVersion(before, *in.ExpectedVersion); err != nil {
			return err
		}
		st, _ := domain.ParseStatus(before.Status)
		reassign := false
		switch {
		case domain.CanAssign(st):
		case domain.CanReassign(st):
			reassign = true
			if before.AssignedDriver != nil && before.AssignedDriver.ID == in.DriverID {
				return apperr.Conflict("already_assigned", "Already assigned to this driver.")
			}
			if st == domain.StatusEnRoute && in.Reason == "" {
				return apperr.Validation("Give a reason: the current driver is already en route.", map[string]string{"reason": "required when reassigning an en-route delivery"})
			}
		default:
			return apperr.Conflict("invalid_state", fmt.Sprintf("A delivery that is %s cannot be assigned.", strings.ReplaceAll(before.Status, "_", " ")))
		}

		var availability, driverName string
		err = tx.QueryRow(ctx, `SELECT availability, display_name FROM drivers WHERE workspace_id = $1 AND id = $2 FOR SHARE`, p.WorkspaceID, in.DriverID).Scan(&availability, &driverName)
		if err != nil {
			return notFound(err, "driver")
		}
		sh, err := currentShift(ctx, tx, p.WorkspaceID, in.DriverID, now)
		if err != nil {
			return err
		}
		if el := checkEligibility(availability, sh, before.Window, ws.Location); !el.Eligible {
			return apperr.Conflict("driver_ineligible", driverName+": "+el.Reason).With("eligibility", el)
		}

		tag, err := tx.Exec(ctx, `UPDATE orders SET status = 'assigned', assigned_driver_id = $3, version = version + 1, updated_at = now()
			WHERE workspace_id = $1 AND id = $2 AND version = $4`, p.WorkspaceID, orderID, in.DriverID, before.Version)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return apperr.Conflict("version_conflict", "The delivery changed while assigning. Reload and try again.")
		}
		endReason := "reassigned"
		if _, err := tx.Exec(ctx, `UPDATE assignments SET ended_at = now(), end_reason = $3 WHERE workspace_id = $1 AND order_id = $2 AND ended_at IS NULL`,
			p.WorkspaceID, orderID, endReason); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO assignments (workspace_id, order_id, driver_id, assigned_by, order_version) VALUES ($1, $2, $3, $4, $5)`,
			p.WorkspaceID, orderID, in.DriverID, p.UserID, before.Version+1); err != nil {
			if isUniqueViolation(err, "assignments_one_open_idx") {
				return apperr.Conflict("concurrent_assignment", "Another assignment was made at the same time.")
			}
			return err
		}
		kind := "assigned"
		if reassign {
			kind = "reassigned"
		}
		if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, actor_user_id, actor_role, driver_id, kind, from_status, to_status, reason, occurred_at, source, order_version)
			VALUES ($1, $2, $3, $4, $5, $6, $7, 'assigned', NULLIF($8, ''), now(), 'dashboard', $9)`,
			p.WorkspaceID, orderID, p.UserID, p.Role, in.DriverID, kind, before.Status, in.Reason, before.Version+1); err != nil {
			return err
		}
		out, err = s.getOrder(ctx, tx, p.WorkspaceID, orderID, false)
		if err != nil {
			return err
		}
		summary := fmt.Sprintf("Assigned %s to %s", out.Reference, driverName)
		if reassign {
			summary = fmt.Sprintf("Reassigned %s from %s to %s", out.Reference, before.AssignedDriver.DisplayName, driverName)
		}
		if err := audit(ctx, tx, p, "order."+kind, "order", orderID, summary, before, out); err != nil {
			return err
		}
		if err := enqueueNotification(ctx, tx, p.WorkspaceID, in.DriverID, orderID, "assignment", "New delivery "+out.Reference,
			fmt.Sprintf("%s, window %s–%s", out.Dropoff.Label, out.Window.Start.In(ws.Location).Format("15:04"), out.Window.End.In(ws.Location).Format("15:04"))); err != nil {
			return err
		}
		if reassign && before.AssignedDriver != nil {
			if err := enqueueNotification(ctx, tx, p.WorkspaceID, before.AssignedDriver.ID, orderID, "unassignment", out.Reference+" was reassigned",
				"This delivery is no longer on your route."); err != nil {
				return err
			}
		}
		return emit(ctx, tx, p.WorkspaceID, "order.updated", out, emitOpts{Drivers: driverIDs(out.AssignedDriver, before.AssignedDriver)})
	})
	return out, err
}

type VersionedInput struct {
	ExpectedVersion *int   `json:"expected_version"`
	Reason          string `json:"reason"`
	Note            string `json:"note"`
}

func (s *Service) Unassign(ctx context.Context, p Principal, orderID string, in VersionedInput) (Order, error) {
	return s.simpleTransition(ctx, p, orderID, in, "unassigned", domain.CanUnassign,
		`status = 'pending', assigned_driver_id = NULL`, "pending", "Unassigned %s")
}

func (s *Service) Requeue(ctx context.Context, p Principal, orderID string, in VersionedInput) (Order, error) {
	return s.simpleTransition(ctx, p, orderID, in, "requeued", domain.CanRequeue,
		`status = 'pending', assigned_driver_id = NULL, attempt = attempt + 1, failure_reason = NULL, failure_note = NULL, failed_at = NULL, arrived_at = NULL`,
		"pending", "Requeued %s for another attempt")
}

func (s *Service) Cancel(ctx context.Context, p Principal, orderID string, in VersionedInput) (Order, error) {
	if !domain.ValidCancelReason(in.Reason) {
		return Order{}, apperr.Validation("Choose a cancellation reason.", map[string]string{"reason": "one of " + strings.Join(domain.CancelReasons, ", ")})
	}
	if in.Reason == "other" && strings.TrimSpace(in.Note) == "" {
		return Order{}, apperr.Validation("Add a note when the reason is Other.", map[string]string{"note": "required for other"})
	}
	return s.simpleTransition(ctx, p, orderID, in, "cancelled", domain.CanCancel,
		`status = 'cancelled', cancelled_at = now(), cancel_reason = $4`, "cancelled", "Cancelled %s")
}

// simpleTransition implements dispatcher operations that change status without choosing a driver.
// setSQL may reference $4 (the reason).
func (s *Service) simpleTransition(ctx context.Context, p Principal, orderID string, in VersionedInput, kind string,
	guard func(domain.Status) bool, setSQL, toStatus, summaryFmt string) (Order, error) {
	if !p.IsDispatcher() {
		return Order{}, apperr.Forbidden("Only dispatchers can change deliveries.")
	}
	if in.ExpectedVersion == nil {
		return Order{}, apperr.Validation("expected_version is required.", map[string]string{"expected_version": "required"})
	}
	if len(in.Note) > 500 {
		return Order{}, apperr.Validation("Note is too long.", map[string]string{"note": "at most 500 characters"})
	}
	var out Order
	err := s.tx(ctx, func(tx pgx.Tx) error {
		before, err := s.getOrder(ctx, tx, p.WorkspaceID, orderID, true)
		if err != nil {
			return err
		}
		if err := checkVersion(before, *in.ExpectedVersion); err != nil {
			return err
		}
		st, _ := domain.ParseStatus(before.Status)
		if !guard(st) {
			verb := map[string]string{"unassigned": "unassign", "requeued": "requeue", "cancelled": "cancel"}[kind]
			return apperr.Conflict("invalid_state", fmt.Sprintf("Cannot %s a delivery that is %s.", verb, strings.ReplaceAll(before.Status, "_", " ")))
		}
		if kind == "requeued" && before.Attempt >= domain.MaxAttempts {
			return apperr.Conflict("too_many_attempts", fmt.Sprintf("%s has had %d attempts. Cancel it or create a new delivery.", before.Reference, before.Attempt))
		}
		args := []any{p.WorkspaceID, orderID, before.Version}
		sql := `UPDATE orders SET ` + setSQL + `, version = version + 1, updated_at = now() WHERE workspace_id = $1 AND id = $2 AND version = $3`
		if strings.Contains(setSQL, "$4") {
			args = append(args, in.Reason)
		}
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE assignments SET ended_at = now(), end_reason = $3 WHERE workspace_id = $1 AND order_id = $2 AND ended_at IS NULL`,
			p.WorkspaceID, orderID, kind); err != nil {
			return err
		}
		var driverID any
		if before.AssignedDriver != nil {
			driverID = before.AssignedDriver.ID
		}
		if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, actor_user_id, actor_role, driver_id, kind, from_status, to_status, reason, note, occurred_at, source, order_version)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULLIF($9, ''), NULLIF($10, ''), now(), 'dashboard', $11)`,
			p.WorkspaceID, orderID, p.UserID, p.Role, driverID, kind, before.Status, toStatus, in.Reason, strings.TrimSpace(in.Note), before.Version+1); err != nil {
			return err
		}
		out, err = s.getOrder(ctx, tx, p.WorkspaceID, orderID, false)
		if err != nil {
			return err
		}
		if err := audit(ctx, tx, p, "order."+kind, "order", orderID, fmt.Sprintf(summaryFmt, out.Reference), before, out); err != nil {
			return err
		}
		if before.AssignedDriver != nil && kind != "requeued" {
			title := out.Reference + " " + kind
			if err := enqueueNotification(ctx, tx, p.WorkspaceID, before.AssignedDriver.ID, orderID, kind, title, "This delivery is no longer on your route."); err != nil {
				return err
			}
		}
		return emit(ctx, tx, p.WorkspaceID, "order.updated", out, emitOpts{Drivers: driverIDs(before.AssignedDriver)})
	})
	return out, err
}

// ---- candidates ----

type Candidate struct {
	DriverID      string      `json:"driver_id"`
	DisplayName   string      `json:"display_name"`
	Availability  string      `json:"availability"`
	VehicleKind   *string     `json:"vehicle_kind"`
	ActiveOrders  int         `json:"active_orders"`
	DistanceM     *float64    `json:"distance_m"`
	DistanceBasis string      `json:"distance_basis"` // live_position | stale_position | shift_start | unknown
	BasisAt       *time.Time  `json:"basis_at"`
	Shift         *Shift      `json:"shift"`
	Eligibility   eligibility `json:"eligibility"`
	Rank          int         `json:"rank"`
}

type CandidateList struct {
	OrderID    string      `json:"order_id"`
	Metric     string      `json:"metric"`
	Candidates []Candidate `json:"candidates"`
}

// Candidates ranks drivers for an order: eligible first, then by straight-line geodesic distance
// (PostGIS, WGS84 spheroid) from the latest position if it is fresh, otherwise from the shift
// start location, then by current workload.
func (s *Service) Candidates(ctx context.Context, p Principal, orderID string) (CandidateList, error) {
	out := CandidateList{Candidates: []Candidate{}}
	if !p.CanRead() {
		return out, apperr.Forbidden("Not allowed.")
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return out, err
	}
	o, err := s.getOrder(ctx, s.DB, p.WorkspaceID, orderID, false)
	if err != nil {
		return out, err
	}
	out.OrderID = o.ID
	out.Metric = fmt.Sprintf("Straight-line geodesic distance to the drop-off (PostGIS, WGS84) from the driver's latest position when it is under %d s old, otherwise from their shift start. Not a road distance. Ties broken by active workload.", ws.Settings.StaleAfterS)
	now := s.Now()
	rows, err := s.DB.Query(ctx, `SELECT d.id, d.display_name, d.availability, v.kind,
			(SELECT count(*) FROM orders x WHERE x.assigned_driver_id = d.id AND x.status IN ('assigned', 'en_route', 'arrived')),
			dp.recorded_at, ST_Distance(dp.point, o.dropoff_point)
		FROM drivers d
		JOIN orders o ON o.id = $2 AND o.workspace_id = $1
		LEFT JOIN vehicles v ON v.id = d.vehicle_id
		LEFT JOIN driver_positions dp ON dp.driver_id = d.id
		WHERE d.workspace_id = $1 ORDER BY d.display_name`, p.WorkspaceID, orderID)
	if err != nil {
		return out, err
	}
	type row struct {
		c      Candidate
		posAt  *time.Time
		posDst *float64
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.c.DriverID, &r.c.DisplayName, &r.c.Availability, &r.c.VehicleKind, &r.c.ActiveOrders, &r.posAt, &r.posDst); err != nil {
			rows.Close()
			return out, err
		}
		list = append(list, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return out, err
	}
	for i := range list {
		c := &list[i].c
		sh, err := currentShift(ctx, s.DB, p.WorkspaceID, c.DriverID, now)
		if err != nil {
			return out, err
		}
		c.Shift = sh
		c.Eligibility = checkEligibility(c.Availability, sh, o.Window, ws.Location)
		stale := time.Duration(ws.Settings.StaleAfterS) * time.Second
		switch {
		case list[i].posAt != nil && now.Sub(*list[i].posAt) <= stale:
			c.DistanceM, c.DistanceBasis, c.BasisAt = list[i].posDst, "live_position", list[i].posAt
		case sh != nil:
			var d float64
			if err := s.DB.QueryRow(ctx, `SELECT ST_Distance(s.start_point, o.dropoff_point) FROM shifts s, orders o WHERE s.id = $1 AND o.id = $2`, sh.ID, orderID).Scan(&d); err != nil {
				return out, err
			}
			c.DistanceM, c.DistanceBasis = &d, "shift_start"
			if list[i].posAt != nil {
				c.DistanceBasis = "shift_start_position_stale"
				c.BasisAt = list[i].posAt
			}
		default:
			c.DistanceBasis = "unknown"
		}
	}
	sort.SliceStable(list, func(a, b int) bool {
		ca, cb := list[a].c, list[b].c
		if ca.Eligibility.Eligible != cb.Eligibility.Eligible {
			return ca.Eligibility.Eligible
		}
		if (ca.DistanceM == nil) != (cb.DistanceM == nil) {
			return ca.DistanceM != nil
		}
		if ca.DistanceM != nil && cb.DistanceM != nil && *ca.DistanceM != *cb.DistanceM {
			return *ca.DistanceM < *cb.DistanceM
		}
		return ca.ActiveOrders < cb.ActiveOrders
	})
	for i := range list {
		list[i].c.Rank = i + 1
		out.Candidates = append(out.Candidates, list[i].c)
	}
	return out, nil
}
