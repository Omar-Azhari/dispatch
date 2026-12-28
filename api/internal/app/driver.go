package app

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/domain"
)

// DriverOrder is the driver's view of an order. It omits other drivers' identities.
type DriverOrder struct {
	ID                   string     `json:"id"`
	Reference            string     `json:"reference"`
	Status               string     `json:"status"`
	Priority             string     `json:"priority"`
	Dropoff              Place      `json:"dropoff"`
	Window               Window     `json:"window"`
	ServiceMinutes       int        `json:"service_minutes"`
	Notes                string     `json:"notes"`
	RecipientPlaceholder string     `json:"recipient_placeholder"`
	Version              int        `json:"version"`
	AssignedToYou        bool       `json:"assigned_to_you"`
	NextStatuses         []string   `json:"next_statuses"`
	FailureReason        *string    `json:"failure_reason"`
	DeliveredAt          *time.Time `json:"delivered_at"`
	ProofCount           int        `json:"proof_count"`
}

func toDriverOrder(o Order, driverID string, proofs int) DriverOrder {
	mine := o.AssignedDriver != nil && o.AssignedDriver.ID == driverID
	d := DriverOrder{ID: o.ID, Reference: o.Reference, Status: o.Status, Priority: o.Priority, Dropoff: o.Dropoff, Window: o.Window,
		ServiceMinutes: o.ServiceMinutes, Version: o.Version, AssignedToYou: mine, FailureReason: o.FailureReason,
		DeliveredAt: o.DeliveredAt, ProofCount: proofs, NextStatuses: []string{}}
	if mine {
		d.Notes, d.RecipientPlaceholder = o.Notes, o.RecipientPlaceholder
		st, _ := domain.ParseStatus(o.Status)
		for _, n := range domain.NextDriverStatuses(st) {
			d.NextStatuses = append(d.NextStatuses, string(n))
		}
	}
	return d
}

type DriverToday struct {
	Driver         Driver        `json:"driver"`
	Workspace      Workspace     `json:"workspace"`
	Shift          *Shift        `json:"shift"`
	Orders         []DriverOrder `json:"orders"`
	Route          *RoutePlan    `json:"route"`
	Conflicts      []Conflict    `json:"conflicts"`
	FailureReasons []string      `json:"failure_reasons"`
	ServerTime     time.Time     `json:"server_time"`
	HeadSeq        int64         `json:"head_seq"`
}

func (s *Service) requireDriver(p Principal) error {
	if !p.IsDriver() || p.DriverID == "" {
		return apperr.Forbidden("This endpoint is for drivers.")
	}
	return nil
}

// DriverToday returns only the calling driver's own work. The driver id comes from the session.
func (s *Service) DriverToday(ctx context.Context, p Principal) (DriverToday, error) {
	var out DriverToday
	if err := s.requireDriver(p); err != nil {
		return out, err
	}
	// One repeatable-read snapshot, so head_seq matches the orders returned and a client can
	// resume the realtime stream from it without missing or double-applying an event.
	err := pgx.BeginTxFunc(ctx, s.DB, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var err error
		out, err = s.driverToday(ctx, tx, p)
		return err
	})
	return out, err
}

func (s *Service) driverToday(ctx context.Context, q pgx.Tx, p Principal) (DriverToday, error) {
	var out DriverToday
	ws, err := s.Workspace(ctx, q, p.WorkspaceID)
	if err != nil {
		return out, err
	}
	out.Workspace = ws
	out.ServerTime = s.Now()
	out.FailureReasons = domain.FailureReasons
	ds, err := s.listDrivers(ctx, q, ws, p.DriverID)
	if err != nil {
		return out, err
	}
	if len(ds) == 0 {
		return out, apperr.NotFound("driver profile")
	}
	out.Driver = ds[0]
	out.Shift = out.Driver.Shift
	day := startOfDay(out.ServerTime, ws.Location)
	rows, err := q.Query(ctx, `SELECT `+orderColumns+`, (SELECT count(*) FROM proof_attachments pa WHERE pa.order_id = o.id)`+orderFrom+`
		WHERE o.workspace_id = $1 AND o.assigned_driver_id = $2 AND (o.status IN ('assigned', 'en_route', 'arrived') OR o.updated_at >= $3)
		ORDER BY o.window_start, o.reference`, p.WorkspaceID, p.DriverID, day.UTC())
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var o Order
		var zid, zcode, zname, did, dname *string
		var proofs int
		if err := rows.Scan(&o.ID, &o.Reference, &o.Status, &o.Priority, &o.Dropoff.Label, &o.Dropoff.Lat, &o.Dropoff.Lng,
			&zid, &zcode, &zname, &o.Window.Start, &o.Window.End, &o.ServiceMinutes, &o.Notes, &o.RecipientPlaceholder,
			&did, &dname, &o.Attempt, &o.Version, &o.FailureReason, &o.FailureNote, &o.CancelReason,
			&o.ArrivedAt, &o.DeliveredAt, &o.FailedAt, &o.CancelledAt, &o.CreatedAt, &o.UpdatedAt, &proofs); err != nil {
			rows.Close()
			return out, err
		}
		if did != nil {
			o.AssignedDriver = &DriverRef{ID: *did, DisplayName: *dname}
		}
		out.Orders = append(out.Orders, toDriverOrder(o, p.DriverID, proofs))
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return out, err
	}
	if out.Orders == nil {
		out.Orders = []DriverOrder{}
	}
	out.Route, err = s.activePlan(ctx, q, ws, p.DriverID)
	if err != nil {
		return out, err
	}
	out.Conflicts, err = s.listConflicts(ctx, q, p.WorkspaceID, "AND c.driver_id = $2 AND c.resolved_at IS NULL AND c.driver_ack_at IS NULL", p.DriverID)
	if err != nil {
		return out, err
	}
	out.HeadSeq, err = HeadSeq(ctx, q, p.WorkspaceID)
	return out, err
}

type StartShiftInput struct {
	LocationMode string `json:"location_mode"` // simulated | device
	Consent      bool   `json:"consent"`
}

// StartShift activates the driver's scheduled shift. Location events are only accepted while a
// shift is active and the driver has explicitly consented to a location mode.
func (s *Service) StartShift(ctx context.Context, p Principal, in StartShiftInput) (Shift, error) {
	if err := s.requireDriver(p); err != nil {
		return Shift{}, err
	}
	if in.LocationMode != "simulated" && in.LocationMode != "device" {
		return Shift{}, apperr.Validation("Choose simulated or device location.", map[string]string{"location_mode": in.LocationMode})
	}
	if !in.Consent {
		return Shift{}, apperr.Validation("Location sharing during the shift needs your explicit consent.", map[string]string{"consent": "required"})
	}
	now := s.Now()
	var out Shift
	err := s.tx(ctx, func(tx pgx.Tx) error {
		sh, err := scanShift(tx.QueryRow(ctx, `SELECT `+shiftColumns+` FROM shifts s WHERE s.workspace_id = $1 AND s.driver_id = $2
			AND s.status IN ('scheduled', 'active') AND s.ends_at > $3 ORDER BY (s.status = 'active') DESC, s.starts_at LIMIT 1 FOR UPDATE`,
			p.WorkspaceID, p.DriverID, now))
		if err == pgx.ErrNoRows {
			return apperr.Conflict("no_shift", "You have no scheduled shift to start.")
		}
		if err != nil {
			return err
		}
		if sh.Status == "active" {
			out = sh
			return nil
		}
		if sh.StartsAt.Sub(now) > 2*time.Hour {
			return apperr.Conflict("shift_not_open", "Your shift starts more than two hours from now.")
		}
		if _, err := tx.Exec(ctx, `UPDATE shifts SET status = 'active', started_at = $3, location_mode = $4, location_consent_at = $3 WHERE workspace_id = $1 AND id = $2`,
			p.WorkspaceID, sh.ID, now, in.LocationMode); err != nil {
			return err
		}
		out, err = scanShift(tx.QueryRow(ctx, `SELECT `+shiftColumns+` FROM shifts s WHERE s.id = $1`, sh.ID))
		if err != nil {
			return err
		}
		if err := audit(ctx, tx, p, "shift.started", "shift", sh.ID, fmt.Sprintf("%s started shift (%s location, consent recorded)", p.DisplayName, in.LocationMode), nil, out); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "shift.updated", map[string]any{"driver_id": p.DriverID, "shift": out}, emitOpts{Drivers: []string{p.DriverID}})
	})
	return out, err
}

// EndShift ends the active shift and removes the driver's live position from the board.
// Location history is kept only for the configured retention period.
func (s *Service) EndShift(ctx context.Context, p Principal) (Shift, error) {
	if err := s.requireDriver(p); err != nil {
		return Shift{}, err
	}
	var out Shift
	err := s.tx(ctx, func(tx pgx.Tx) error {
		sh, err := scanShift(tx.QueryRow(ctx, `SELECT `+shiftColumns+` FROM shifts s WHERE s.workspace_id = $1 AND s.driver_id = $2 AND s.status = 'active' FOR UPDATE`,
			p.WorkspaceID, p.DriverID))
		if err == pgx.ErrNoRows {
			return apperr.Conflict("no_active_shift", "No active shift to end.")
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE shifts SET status = 'ended', ended_at = now() WHERE id = $1`, sh.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM driver_positions WHERE driver_id = $1`, p.DriverID); err != nil {
			return err
		}
		out, err = scanShift(tx.QueryRow(ctx, `SELECT `+shiftColumns+` FROM shifts s WHERE s.id = $1`, sh.ID))
		if err != nil {
			return err
		}
		if err := audit(ctx, tx, p, "shift.ended", "shift", sh.ID, p.DisplayName+" ended shift", nil, out); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "shift.updated", map[string]any{"driver_id": p.DriverID, "shift": out, "position_cleared": true}, emitOpts{Drivers: []string{p.DriverID}})
	})
	s.sims.ForgetDriver(p.WorkspaceID, p.DriverID)
	return out, err
}

// ---- offline sync ----

type SyncEvent struct {
	ClientEventID string          `json:"client_event_id"`
	OrderID       string          `json:"order_id"`
	ToStatus      string          `json:"to_status"`
	Reason        string          `json:"reason"`
	Note          string          `json:"note"`
	OccurredAt    time.Time       `json:"occurred_at"`
	BaseVersion   int             `json:"base_version"`
	Confirmation  json.RawMessage `json:"confirmation,omitempty"`
}

type SyncInput struct {
	DeviceID string      `json:"device_id"`
	Source   string      `json:"source"` // driver_app | driver_web | simulator
	Events   []SyncEvent `json:"events"`
}

type SyncConflictInfo struct {
	ID           string `json:"id"`
	Reason       string `json:"reason"`
	Message      string `json:"message"`
	ServerStatus string `json:"server_status"`
}

type SyncResult struct {
	ClientEventID string            `json:"client_event_id"`
	Outcome       string            `json:"outcome"` // applied | duplicate | conflict | rejected | retry
	Order         *DriverOrder      `json:"order,omitempty"`
	Conflict      *SyncConflictInfo `json:"conflict,omitempty"`
	Error         *apperr.Error     `json:"error,omitempty"`
	Noop          bool              `json:"noop,omitempty"`
	// OriginalOutcome is set on a replay ("duplicate") to the outcome stored the first time.
	OriginalOutcome string `json:"original_outcome,omitempty"`
}

type SyncResponse struct {
	Results    []SyncResult `json:"results"`
	Applied    int          `json:"applied"`
	Duplicates int          `json:"duplicates"`
	Conflicts  int          `json:"conflicts"`
	Rejected   int          `json:"rejected"`
	Retry      int          `json:"retry"`
	ServerTime time.Time    `json:"server_time"`
}

var clientIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

const maxSyncBatch = 100

// Sync applies queued driver intents in order. Each event is idempotent by client_event_id:
// replaying it returns the stored outcome. An intent that no longer fits the server state is
// recorded as a conflict for review and never applied.
func (s *Service) Sync(ctx context.Context, p Principal, in SyncInput) (SyncResponse, error) {
	var resp SyncResponse
	if err := s.requireDriver(p); err != nil {
		return resp, err
	}
	if len(in.Events) == 0 {
		return resp, apperr.Validation("No events to sync.", map[string]string{"events": "required"})
	}
	if len(in.Events) > maxSyncBatch {
		return resp, apperr.Validation(fmt.Sprintf("At most %d events per sync batch.", maxSyncBatch), map[string]string{"events": "too many"})
	}
	if !clientIDPattern.MatchString(in.DeviceID) {
		return resp, apperr.Validation("device_id must be 8–64 URL-safe characters.", map[string]string{"device_id": "invalid"})
	}
	source := in.Source
	if source != "driver_app" && source != "driver_web" && source != "simulator" {
		source = "driver_web"
	}
	// Events in a batch are applied in order. Once one event for an order must be retried, later
	// events for that order are retried too: judging them against the unchanged state would turn
	// a temporary failure into a permanent conflict.
	blocked := map[string]bool{}
	for _, ev := range in.Events {
		var r SyncResult
		if blocked[ev.OrderID] {
			r = SyncResult{ClientEventID: ev.ClientEventID, Outcome: "retry",
				Error: apperr.New(503, "blocked_by_earlier_event", "An earlier event for this order must be applied first.")}
		} else {
			r = s.syncOne(ctx, p, source, ev)
		}
		if r.Outcome == "retry" {
			blocked[ev.OrderID] = true
		}
		switch r.Outcome {
		case "applied":
			resp.Applied++
		case "duplicate":
			resp.Duplicates++
		case "conflict":
			resp.Conflicts++
		case "rejected":
			resp.Rejected++
		case "retry":
			resp.Retry++
		}
		resp.Results = append(resp.Results, r)
	}
	resp.ServerTime = s.Now()
	_, err := s.DB.Exec(ctx, `INSERT INTO sync_attempts (workspace_id, user_id, driver_id, device_id, received, applied, duplicates, conflicts, rejected)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, p.WorkspaceID, p.UserID, p.DriverID, in.DeviceID, len(in.Events),
		resp.Applied, resp.Duplicates, resp.Conflicts, resp.Rejected)
	return resp, err
}

func rejected(id string, e *apperr.Error) SyncResult {
	return SyncResult{ClientEventID: id, Outcome: "rejected", Error: e}
}

func (s *Service) syncOne(ctx context.Context, p Principal, source string, ev SyncEvent) SyncResult {
	if !clientIDPattern.MatchString(ev.ClientEventID) {
		return rejected(ev.ClientEventID, apperr.BadRequest("invalid_event_id", "client_event_id must be 8–64 URL-safe characters."))
	}
	now := s.Now()

	// Replay: return the stored outcome. An id owned by another driver is refused, so one driver
	// cannot probe or replay another's events.
	var owner string
	var stored []byte
	err := s.DB.QueryRow(ctx, `SELECT driver_id, response FROM sync_results WHERE workspace_id = $1 AND client_event_id = $2`,
		p.WorkspaceID, ev.ClientEventID).Scan(&owner, &stored)
	if err == nil {
		if owner != p.DriverID {
			return rejected(ev.ClientEventID, apperr.Forbidden("This event id belongs to another driver."))
		}
		var r SyncResult
		_ = json.Unmarshal(stored, &r)
		if r.OriginalOutcome == "" {
			r.OriginalOutcome = r.Outcome
		}
		r.Outcome = "duplicate"
		return r
	} else if err != pgx.ErrNoRows {
		return SyncResult{ClientEventID: ev.ClientEventID, Outcome: "retry", Error: apperr.New(503, "temporary", "Temporary server error; will retry.")}
	}

	to, ok := domain.ParseStatus(ev.ToStatus)
	if !ok {
		return s.storeRejected(ctx, p, ev, apperr.Validation("Unknown status.", map[string]string{"to_status": ev.ToStatus}))
	}
	if _, err := uuid.Parse(ev.OrderID); err != nil {
		return s.storeRejected(ctx, p, ev, apperr.NotFound("order"))
	}
	if ev.OccurredAt.IsZero() {
		return s.storeRejected(ctx, p, ev, apperr.Validation("occurred_at is required.", map[string]string{"occurred_at": "required"}))
	}
	if ev.OccurredAt.After(now.Add(5 * time.Minute)) {
		return s.storeRejected(ctx, p, ev, apperr.Validation("occurred_at is in the future; check the device clock.", map[string]string{"occurred_at": "future"}))
	}
	if now.Sub(ev.OccurredAt) > 48*time.Hour {
		return s.storeRejected(ctx, p, ev, apperr.Validation("Event is older than 48 hours.", map[string]string{"occurred_at": "too old"}))
	}
	ev.Reason = strings.TrimSpace(ev.Reason)
	ev.Note = strings.TrimSpace(ev.Note)
	if len(ev.Note) > 500 {
		return s.storeRejected(ctx, p, ev, apperr.Validation("Note is too long.", map[string]string{"note": "at most 500 characters"}))
	}
	if to == domain.StatusFailed && !domain.ValidFailureReason(ev.Reason) {
		return s.storeRejected(ctx, p, ev, apperr.Validation("Choose why the attempt failed.", map[string]string{"reason": "one of " + strings.Join(domain.FailureReasons, ", ")}))
	}
	if to == domain.StatusFailed && ev.Reason == "other" && ev.Note == "" {
		return s.storeRejected(ctx, p, ev, apperr.Validation("Add a note when the reason is Other.", map[string]string{"note": "required"}))
	}
	if len(ev.Confirmation) > 2048 {
		return s.storeRejected(ctx, p, ev, apperr.Validation("Confirmation payload too large.", map[string]string{"confirmation": "too large"}))
	}

	var result SyncResult
	err = s.tx(ctx, func(tx pgx.Tx) error {
		o, err := s.getOrder(ctx, tx, p.WorkspaceID, ev.OrderID, true)
		if err != nil {
			if apperr.As(err) != nil {
				result = rejected(ev.ClientEventID, apperr.As(err))
				return s.saveResult(ctx, tx, p, ev, "rejected", result)
			}
			return err
		}
		var shiftActive, everAssigned bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM shifts WHERE workspace_id = $1 AND driver_id = $2 AND status = 'active'),
				EXISTS (SELECT 1 FROM assignments WHERE workspace_id = $1 AND driver_id = $2 AND order_id = $3)`,
			p.WorkspaceID, p.DriverID, o.ID).Scan(&shiftActive, &everAssigned); err != nil {
			return err
		}
		mine := o.AssignedDriver != nil && o.AssignedDriver.ID == p.DriverID
		if !mine && !everAssigned {
			// Never this driver's delivery: answer exactly as for a missing order, so a driver
			// cannot discover or open conflicts on other drivers' work.
			result = rejected(ev.ClientEventID, apperr.NotFound("order"))
			return s.saveResult(ctx, tx, p, ev, "rejected", result)
		}
		cur, _ := domain.ParseStatus(o.Status)

		conflict := func(reason, msg string) error {
			var cid string
			err := tx.QueryRow(ctx, `INSERT INTO sync_conflicts (workspace_id, order_id, driver_id, client_event_id, attempted_status, server_status, reason, occurred_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
				p.WorkspaceID, o.ID, p.DriverID, ev.ClientEventID, string(to), o.Status, reason, ev.OccurredAt).Scan(&cid)
			if err != nil {
				return err
			}
			do := toDriverOrder(o, p.DriverID, 0)
			result = SyncResult{ClientEventID: ev.ClientEventID, Outcome: "conflict", Order: &do,
				Conflict: &SyncConflictInfo{ID: cid, Reason: reason, Message: msg, ServerStatus: o.Status}}
			if err := audit(ctx, tx, p, "sync.conflict", "order", o.ID,
				fmt.Sprintf("Offline %s from %s for %s conflicts: %s", strings.ReplaceAll(string(to), "_", " "), p.DisplayName, o.Reference, msg), nil,
				map[string]any{"client_event_id": ev.ClientEventID, "attempted": to, "server_status": o.Status, "reason": reason}); err != nil {
				return err
			}
			if err := s.saveResult(ctx, tx, p, ev, "conflict", result); err != nil {
				return err
			}
			c, err := s.listConflicts(ctx, tx, p.WorkspaceID, "AND c.id = $2", cid)
			if err != nil {
				return err
			}
			return emit(ctx, tx, p.WorkspaceID, "conflict.opened", c[0], emitOpts{Drivers: []string{p.DriverID}})
		}

		switch {
		case cur == domain.StatusCancelled:
			return conflict("cancelled", fmt.Sprintf("%s was cancelled by dispatch.", o.Reference))
		case !mine:
			return conflict("reassigned", fmt.Sprintf("%s was reassigned to another driver.", o.Reference))
		case cur == to:
			do := toDriverOrder(o, p.DriverID, 0)
			result = SyncResult{ClientEventID: ev.ClientEventID, Outcome: "applied", Order: &do, Noop: true}
			return s.saveResult(ctx, tx, p, ev, "applied", result)
		case !domain.CanDriverTransition(cur, to):
			return conflict("invalid_transition", fmt.Sprintf("%s is %s on the server; it cannot move to %s.", o.Reference,
				strings.ReplaceAll(o.Status, "_", " "), strings.ReplaceAll(string(to), "_", " ")))
		case !shiftActive:
			result = SyncResult{ClientEventID: ev.ClientEventID, Outcome: "retry", Error: apperr.Conflict("no_active_shift", "Start your shift to sync this change.")}
			return nil
		}

		occurred := ev.OccurredAt
		if occurred.After(now) {
			occurred = now
		}
		set := "status = $3, version = version + 1, updated_at = now()"
		switch to {
		case domain.StatusArrived:
			set += ", arrived_at = $4"
		case domain.StatusDelivered:
			set += ", delivered_at = $4, arrived_at = COALESCE(arrived_at, $4)"
		case domain.StatusFailed:
			set += ", failed_at = $4, failure_reason = $5, failure_note = NULLIF($6, '')"
		}
		args := []any{p.WorkspaceID, o.ID, string(to)}
		if to != domain.StatusEnRoute {
			args = append(args, occurred)
		}
		if to == domain.StatusFailed {
			args = append(args, ev.Reason, ev.Note)
		}
		if _, err := tx.Exec(ctx, `UPDATE orders SET `+set+` WHERE workspace_id = $1 AND id = $2`, args...); err != nil {
			return err
		}
		if to.Terminal() {
			if _, err := tx.Exec(ctx, `UPDATE assignments SET ended_at = now(), end_reason = $3 WHERE workspace_id = $1 AND order_id = $2 AND ended_at IS NULL`,
				p.WorkspaceID, o.ID, string(to)); err != nil {
				return err
			}
		}
		note := ev.Note
		if len(ev.Confirmation) > 0 && string(ev.Confirmation) != "null" {
			var conf struct {
				Method string `json:"method"`
				Name   string `json:"name"`
			}
			_ = json.Unmarshal(ev.Confirmation, &conf)
			if conf.Method != "" {
				extra := "Confirmation: " + conf.Method
				if conf.Name != "" {
					extra += " (" + conf.Name + ")"
				}
				note = strings.TrimSpace(strings.Join([]string{note, extra}, " · "))
				note = strings.TrimPrefix(note, "· ")
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, client_event_id, actor_user_id, actor_role, driver_id, kind, from_status, to_status, reason, note, occurred_at, source, order_version)
			VALUES ($1, $2, $3, $4, 'driver', $5, 'transition', $6, $7, NULLIF($8, ''), NULLIF($9, ''), $10, $11, $12)`,
			p.WorkspaceID, o.ID, ev.ClientEventID, p.UserID, p.DriverID, o.Status, string(to), ev.Reason, note, occurred, source, o.Version+1); err != nil {
			return err
		}
		after, err := s.getOrder(ctx, tx, p.WorkspaceID, o.ID, false)
		if err != nil {
			return err
		}
		lag := ""
		if d := now.Sub(ev.OccurredAt); d > time.Minute {
			lag = fmt.Sprintf(" (synced %s after it happened)", d.Round(time.Second))
		}
		if err := audit(ctx, tx, p, "order.transition", "order", o.ID,
			fmt.Sprintf("%s marked %s %s%s", p.DisplayName, o.Reference, strings.ReplaceAll(string(to), "_", " "), lag), o, after); err != nil {
			return err
		}
		do := toDriverOrder(after, p.DriverID, 0)
		result = SyncResult{ClientEventID: ev.ClientEventID, Outcome: "applied", Order: &do}
		if err := s.saveResult(ctx, tx, p, ev, "applied", result); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "order.updated", after, emitOpts{Drivers: []string{p.DriverID}})
	})
	if err != nil {
		if isUniqueViolation(err, "") {
			// A concurrent request with the same client_event_id won the race; report it as a replay
			// of the stored outcome.
			r := SyncResult{ClientEventID: ev.ClientEventID, Outcome: "duplicate"}
			var stored []byte
			if s.DB.QueryRow(ctx, `SELECT response FROM sync_results WHERE workspace_id = $1 AND client_event_id = $2`,
				p.WorkspaceID, ev.ClientEventID).Scan(&stored) == nil && json.Unmarshal(stored, &r) == nil {
				r.OriginalOutcome, r.Outcome = r.Outcome, "duplicate"
			}
			return r
		}
		s.Log.Error("sync event failed", "err", err, "client_event_id", ev.ClientEventID)
		return SyncResult{ClientEventID: ev.ClientEventID, Outcome: "retry", Error: apperr.New(503, "temporary", "Temporary server error; will retry.")}
	}
	return result
}

func (s *Service) saveResult(ctx context.Context, tx pgx.Tx, p Principal, ev SyncEvent, outcome string, r SyncResult) error {
	b, _ := json.Marshal(r)
	var orderID any
	if _, err := uuid.Parse(ev.OrderID); err == nil {
		orderID = ev.OrderID
	}
	_, err := tx.Exec(ctx, `INSERT INTO sync_results (workspace_id, client_event_id, driver_id, order_id, outcome, response) VALUES ($1, $2, $3, $4, $5, $6)`,
		p.WorkspaceID, ev.ClientEventID, p.DriverID, orderID, outcome, b)
	return err
}

func (s *Service) storeRejected(ctx context.Context, p Principal, ev SyncEvent, e *apperr.Error) SyncResult {
	r := rejected(ev.ClientEventID, e)
	err := s.tx(ctx, func(tx pgx.Tx) error { return s.saveResult(ctx, tx, p, ev, "rejected", r) })
	if err != nil && !isUniqueViolation(err, "") {
		s.Log.Warn("could not store rejected sync result", "err", err)
	}
	return r
}
