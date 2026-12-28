package app

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/domain"
)

type Place struct {
	Label string  `json:"label"`
	Lat   float64 `json:"lat"`
	Lng   float64 `json:"lng"`
}

type Window struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
}

type ZoneRef struct {
	ID   string `json:"id"`
	Code string `json:"code"`
	Name string `json:"name"`
}

type DriverRef struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
}

type Order struct {
	ID                   string     `json:"id"`
	Reference            string     `json:"reference"`
	Status               string     `json:"status"`
	Priority             string     `json:"priority"`
	Dropoff              Place      `json:"dropoff"`
	Zone                 *ZoneRef   `json:"zone"`
	Window               Window     `json:"window"`
	ServiceMinutes       int        `json:"service_minutes"`
	Notes                string     `json:"notes"`
	RecipientPlaceholder string     `json:"recipient_placeholder"`
	AssignedDriver       *DriverRef `json:"assigned_driver"`
	Attempt              int        `json:"attempt"`
	Version              int        `json:"version"`
	FailureReason        *string    `json:"failure_reason"`
	FailureNote          *string    `json:"failure_note"`
	CancelReason         *string    `json:"cancel_reason"`
	ArrivedAt            *time.Time `json:"arrived_at"`
	DeliveredAt          *time.Time `json:"delivered_at"`
	FailedAt             *time.Time `json:"failed_at"`
	CancelledAt          *time.Time `json:"cancelled_at"`
	CreatedAt            time.Time  `json:"created_at"`
	UpdatedAt            time.Time  `json:"updated_at"`
	OnTime               *bool      `json:"on_time"`
}

const orderColumns = `o.id, o.reference, o.status, o.priority, o.dropoff_label,
	ST_Y(o.dropoff_point::geometry), ST_X(o.dropoff_point::geometry),
	z.id, z.code, z.name,
	o.window_start, o.window_end, o.service_minutes, o.notes, o.recipient_placeholder,
	d.id, d.display_name,
	o.attempt, o.version, o.failure_reason, o.failure_note, o.cancel_reason,
	o.arrived_at, o.delivered_at, o.failed_at, o.cancelled_at, o.created_at, o.updated_at`

const orderFrom = ` FROM orders o
	LEFT JOIN zones z ON z.id = o.zone_id
	LEFT JOIN drivers d ON d.id = o.assigned_driver_id `

func scanOrder(row pgx.Row) (Order, error) {
	var o Order
	var zid, zcode, zname, did, dname *string
	err := row.Scan(&o.ID, &o.Reference, &o.Status, &o.Priority, &o.Dropoff.Label, &o.Dropoff.Lat, &o.Dropoff.Lng,
		&zid, &zcode, &zname, &o.Window.Start, &o.Window.End, &o.ServiceMinutes, &o.Notes, &o.RecipientPlaceholder,
		&did, &dname, &o.Attempt, &o.Version, &o.FailureReason, &o.FailureNote, &o.CancelReason,
		&o.ArrivedAt, &o.DeliveredAt, &o.FailedAt, &o.CancelledAt, &o.CreatedAt, &o.UpdatedAt)
	if err != nil {
		return o, err
	}
	if zid != nil {
		o.Zone = &ZoneRef{ID: *zid, Code: *zcode, Name: *zname}
	}
	if did != nil {
		o.AssignedDriver = &DriverRef{ID: *did, DisplayName: *dname}
	}
	if o.DeliveredAt != nil {
		o.OnTime = ptr(domain.OnTime(*o.DeliveredAt, o.Window.Start, o.Window.End))
	}
	return o, nil
}

func (s *Service) getOrder(ctx context.Context, q querier, workspaceID, id string, forUpdate bool) (Order, error) {
	if _, err := uuid.Parse(id); err != nil {
		return Order{}, apperr.NotFound("order")
	}
	sql := `SELECT ` + orderColumns + orderFrom + ` WHERE o.workspace_id = $1 AND o.id = $2`
	if forUpdate {
		sql += ` FOR UPDATE OF o`
	}
	o, err := scanOrder(q.QueryRow(ctx, sql, workspaceID, id))
	return o, notFound(err, "order")
}

// ---- listing ----

type OrderFilter struct {
	Statuses   []string
	Priorities []string
	DriverID   string
	Unassigned bool
	Query      string
	Day        string // YYYY-MM-DD in workspace timezone, filters on window start
	Sort       string
	Desc       bool
	Page       int
	PageSize   int
}

type OrderPage struct {
	Items    []Order `json:"items"`
	Total    int     `json:"total"`
	Page     int     `json:"page"`
	PageSize int     `json:"page_size"`
	HeadSeq  int64   `json:"head_seq"`
}

var sortColumns = map[string]string{
	"window_start": "o.window_start",
	"created_at":   "o.created_at",
	"reference":    "o.reference",
	"status":       "array_position(ARRAY['pending','assigned','en_route','arrived','failed','delivered','cancelled'], o.status)",
	"priority":     "array_position(ARRAY['urgent','priority','standard'], o.priority)",
	"updated_at":   "o.updated_at",
}

var dayPattern = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func (s *Service) ListOrders(ctx context.Context, p Principal, f OrderFilter) (OrderPage, error) {
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return OrderPage{}, err
	}
	where := []string{"o.workspace_id = $1"}
	args := []any{p.WorkspaceID}
	add := func(cond string, v any) {
		args = append(args, v)
		where = append(where, strings.ReplaceAll(cond, "?", "$"+strconv.Itoa(len(args))))
	}
	if len(f.Statuses) > 0 {
		for _, st := range f.Statuses {
			if _, ok := domain.ParseStatus(st); !ok {
				return OrderPage{}, apperr.Validation("Unknown status filter.", map[string]string{"status": st})
			}
		}
		add("o.status = ANY(?)", f.Statuses)
	}
	if len(f.Priorities) > 0 {
		for _, pr := range f.Priorities {
			if _, ok := domain.ParsePriority(pr); !ok {
				return OrderPage{}, apperr.Validation("Unknown priority filter.", map[string]string{"priority": pr})
			}
		}
		add("o.priority = ANY(?)", f.Priorities)
	}
	if f.DriverID != "" {
		if _, err := uuid.Parse(f.DriverID); err != nil {
			return OrderPage{}, apperr.Validation("Invalid driver filter.", map[string]string{"driver_id": "must be a UUID"})
		}
		add("o.assigned_driver_id = ?", f.DriverID)
	}
	if f.Unassigned {
		where = append(where, "o.assigned_driver_id IS NULL")
	}
	if q := strings.TrimSpace(f.Query); q != "" {
		if len(q) > 80 {
			q = q[:80]
		}
		add("(o.reference || ' ' || o.dropoff_label) ILIKE ?", "%"+escapeLike(q)+"%")
	}
	if f.Day != "" {
		if !dayPattern.MatchString(f.Day) {
			return OrderPage{}, apperr.Validation("Day must be YYYY-MM-DD.", map[string]string{"day": f.Day})
		}
		day, err := time.ParseInLocation("2006-01-02", f.Day, ws.Location)
		if err != nil {
			return OrderPage{}, apperr.Validation("Invalid day.", map[string]string{"day": f.Day})
		}
		add("o.window_start >= ?", day.UTC())
		add("o.window_start < ?", day.AddDate(0, 0, 1).UTC())
	}
	col, ok := sortColumns[f.Sort]
	if !ok {
		col = sortColumns["window_start"]
	}
	dir := "ASC"
	if f.Desc {
		dir = "DESC"
	}
	if f.PageSize <= 0 || f.PageSize > 100 {
		f.PageSize = 50
	}
	if f.Page <= 0 {
		f.Page = 1
	}
	cond := strings.Join(where, " AND ")
	var page OrderPage
	page.Page, page.PageSize = f.Page, f.PageSize
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM orders o WHERE `+cond, args...).Scan(&page.Total); err != nil {
		return page, err
	}
	argsPage := append(append([]any{}, args...), f.PageSize, (f.Page-1)*f.PageSize)
	rows, err := s.DB.Query(ctx, `SELECT `+orderColumns+orderFrom+` WHERE `+cond+
		fmt.Sprintf(` ORDER BY %s %s, o.reference ASC LIMIT $%d OFFSET $%d`, col, dir, len(args)+1, len(args)+2), argsPage...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	page.Items = []Order{}
	for rows.Next() {
		o, err := scanOrder(rows)
		if err != nil {
			return page, err
		}
		page.Items = append(page.Items, o)
	}
	if err := rows.Err(); err != nil {
		return page, err
	}
	page.HeadSeq, err = HeadSeq(ctx, s.DB, p.WorkspaceID)
	return page, err
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

// ---- detail ----

type TimelineEntry struct {
	ID            string    `json:"id"`
	Kind          string    `json:"kind"`
	FromStatus    *string   `json:"from_status"`
	ToStatus      *string   `json:"to_status"`
	Reason        *string   `json:"reason"`
	Note          *string   `json:"note"`
	ActorName     *string   `json:"actor_name"`
	ActorRole     string    `json:"actor_role"`
	DriverName    *string   `json:"driver_name"`
	Source        string    `json:"source"`
	ClientEventID *string   `json:"client_event_id"`
	OccurredAt    time.Time `json:"occurred_at"`
	RecordedAt    time.Time `json:"recorded_at"`
	OrderVersion  int       `json:"order_version"`
}

type AssignmentEntry struct {
	DriverID     string     `json:"driver_id"`
	DriverName   string     `json:"driver_name"`
	AssignedBy   *string    `json:"assigned_by"`
	AssignedAt   time.Time  `json:"assigned_at"`
	EndedAt      *time.Time `json:"ended_at"`
	EndReason    *string    `json:"end_reason"`
	OrderVersion int        `json:"order_version"`
}

type Proof struct {
	ID          string    `json:"id"`
	Kind        string    `json:"kind"`
	ContentType string    `json:"content_type"`
	SizeBytes   int       `json:"size_bytes"`
	SHA256      string    `json:"sha256"`
	UploadedBy  *string   `json:"uploaded_by"`
	CreatedAt   time.Time `json:"created_at"`
	URL         string    `json:"url"`
}

type AuditEntry struct {
	ID            int64     `json:"id"`
	Action        string    `json:"action"`
	EntityType    string    `json:"entity_type"`
	EntityID      *string   `json:"entity_id"`
	Summary       string    `json:"summary"`
	ActorName     *string   `json:"actor_name"`
	ActorRole     *string   `json:"actor_role"`
	CorrelationID *string   `json:"correlation_id"`
	CreatedAt     time.Time `json:"created_at"`
}

type OrderDetail struct {
	Order       Order             `json:"order"`
	Timeline    []TimelineEntry   `json:"timeline"`
	Assignments []AssignmentEntry `json:"assignments"`
	Proofs      []Proof           `json:"proofs"`
	Conflicts   []Conflict        `json:"conflicts"`
	Audit       []AuditEntry      `json:"audit"`
	Allowed     AllowedActions    `json:"allowed_actions"`
}

type AllowedActions struct {
	Assign   bool `json:"assign"`
	Reassign bool `json:"reassign"`
	Unassign bool `json:"unassign"`
	Cancel   bool `json:"cancel"`
	Requeue  bool `json:"requeue"`
	Edit     bool `json:"edit"`
	EditStop bool `json:"edit_stop"`
}

func allowedFor(p Principal, st domain.Status) AllowedActions {
	if !p.IsDispatcher() {
		return AllowedActions{}
	}
	return AllowedActions{
		Assign: domain.CanAssign(st), Reassign: domain.CanReassign(st), Unassign: domain.CanUnassign(st),
		Cancel: domain.CanCancel(st), Requeue: domain.CanRequeue(st), Edit: !st.Terminal(), EditStop: domain.CanEditStop(st),
	}
}

func (s *Service) OrderDetail(ctx context.Context, p Principal, id string) (OrderDetail, error) {
	var d OrderDetail
	o, err := s.getOrder(ctx, s.DB, p.WorkspaceID, id, false)
	if err != nil {
		return d, err
	}
	d.Order = o
	st, _ := domain.ParseStatus(o.Status)
	d.Allowed = allowedFor(p, st)

	rows, err := s.DB.Query(ctx, `SELECT e.id, e.kind, e.from_status, e.to_status, e.reason, e.note, u.display_name, e.actor_role,
		dr.display_name, e.source, e.client_event_id, e.occurred_at, e.recorded_at, e.order_version
		FROM delivery_events e LEFT JOIN users u ON u.id = e.actor_user_id LEFT JOIN drivers dr ON dr.id = e.driver_id
		WHERE e.workspace_id = $1 AND e.order_id = $2 ORDER BY e.recorded_at, e.order_version`, p.WorkspaceID, id)
	if err != nil {
		return d, err
	}
	d.Timeline, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (TimelineEntry, error) {
		var t TimelineEntry
		err := r.Scan(&t.ID, &t.Kind, &t.FromStatus, &t.ToStatus, &t.Reason, &t.Note, &t.ActorName, &t.ActorRole,
			&t.DriverName, &t.Source, &t.ClientEventID, &t.OccurredAt, &t.RecordedAt, &t.OrderVersion)
		return t, err
	})
	if err != nil {
		return d, err
	}

	rows, err = s.DB.Query(ctx, `SELECT a.driver_id, dr.display_name, u.display_name, a.assigned_at, a.ended_at, a.end_reason, a.order_version
		FROM assignments a JOIN drivers dr ON dr.id = a.driver_id LEFT JOIN users u ON u.id = a.assigned_by
		WHERE a.workspace_id = $1 AND a.order_id = $2 ORDER BY a.assigned_at`, p.WorkspaceID, id)
	if err != nil {
		return d, err
	}
	d.Assignments, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (AssignmentEntry, error) {
		var a AssignmentEntry
		err := r.Scan(&a.DriverID, &a.DriverName, &a.AssignedBy, &a.AssignedAt, &a.EndedAt, &a.EndReason, &a.OrderVersion)
		return a, err
	})
	if err != nil {
		return d, err
	}

	d.Proofs, err = s.listProofs(ctx, s.DB, p.WorkspaceID, id)
	if err != nil {
		return d, err
	}
	d.Conflicts, err = s.listConflicts(ctx, s.DB, p.WorkspaceID, "AND c.order_id = $2", id)
	if err != nil {
		return d, err
	}

	rows, err = s.DB.Query(ctx, `SELECT a.id, a.action, a.entity_type, a.entity_id, a.summary, u.display_name, a.actor_role, a.correlation_id, a.created_at
		FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
		WHERE a.workspace_id = $1 AND a.entity_id = $2 ORDER BY a.created_at DESC, a.id DESC LIMIT 100`, p.WorkspaceID, id)
	if err != nil {
		return d, err
	}
	d.Audit, err = pgx.CollectRows(rows, scanAudit)
	return d, err
}

func scanAudit(r pgx.CollectableRow) (AuditEntry, error) {
	var a AuditEntry
	err := r.Scan(&a.ID, &a.Action, &a.EntityType, &a.EntityID, &a.Summary, &a.ActorName, &a.ActorRole, &a.CorrelationID, &a.CreatedAt)
	return a, err
}

func (s *Service) listProofs(ctx context.Context, q querier, workspaceID, orderID string) ([]Proof, error) {
	rows, err := q.Query(ctx, `SELECT p.id, p.kind, p.content_type, p.size_bytes, p.sha256, u.display_name, p.created_at
		FROM proof_attachments p LEFT JOIN users u ON u.id = p.uploaded_by
		WHERE p.workspace_id = $1 AND p.order_id = $2 ORDER BY p.created_at`, workspaceID, orderID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Proof, error) {
		var pr Proof
		err := r.Scan(&pr.ID, &pr.Kind, &pr.ContentType, &pr.SizeBytes, &pr.SHA256, &pr.UploadedBy, &pr.CreatedAt)
		pr.URL = fmt.Sprintf("/api/v1/orders/%s/proofs/%s", orderID, pr.ID)
		return pr, err
	})
}

// ---- create / edit ----

type OrderInput struct {
	Reference            *string `json:"reference"`
	Priority             *string `json:"priority"`
	Dropoff              *Place  `json:"dropoff"`
	Window               *Window `json:"window"`
	ServiceMinutes       *int    `json:"service_minutes"`
	Notes                *string `json:"notes"`
	RecipientPlaceholder *string `json:"recipient_placeholder"`
	ExpectedVersion      *int    `json:"expected_version"`
}

func validateOrderFields(in OrderInput, now time.Time, creating bool) map[string]string {
	errs := map[string]string{}
	if in.Priority != nil {
		if _, ok := domain.ParsePriority(*in.Priority); !ok {
			errs["priority"] = "Choose standard, priority or urgent."
		}
	}
	if creating && in.Dropoff == nil {
		errs["dropoff"] = "Drop-off location is required."
	}
	if in.Dropoff != nil {
		l := strings.TrimSpace(in.Dropoff.Label)
		if len(l) < 3 || len(l) > 120 {
			errs["dropoff.label"] = "Label must be 3–120 characters."
		}
		if msg := domain.ValidateCoordinate(in.Dropoff.Lat, in.Dropoff.Lng, domain.MelbourneMetro); msg != "" {
			errs["dropoff.coordinates"] = msg
		}
	}
	if creating && in.Window == nil {
		errs["window"] = "Delivery window is required."
	}
	if in.Window != nil {
		if msg := domain.ValidateWindow(in.Window.Start, in.Window.End, now, domain.DefaultWindowRules); msg != "" {
			errs["window"] = msg
		}
	}
	if in.ServiceMinutes != nil && (*in.ServiceMinutes < 1 || *in.ServiceMinutes > 120) {
		errs["service_minutes"] = "Service time must be 1–120 minutes."
	}
	if in.Notes != nil && len(*in.Notes) > 1000 {
		errs["notes"] = "Notes can be at most 1000 characters."
	}
	if in.RecipientPlaceholder != nil && len(*in.RecipientPlaceholder) > 80 {
		errs["recipient_placeholder"] = "At most 80 characters."
	}
	return errs
}

func (s *Service) CreateOrder(ctx context.Context, p Principal, in OrderInput) (Order, error) {
	if !p.IsDispatcher() {
		return Order{}, apperr.Forbidden("Only dispatchers can create deliveries.")
	}
	now := s.Now()
	errs := validateOrderFields(in, now, true)
	ref := ""
	if in.Reference != nil && strings.TrimSpace(*in.Reference) != "" {
		var msg string
		ref, msg = domain.NormalizeReference(*in.Reference)
		if msg != "" {
			errs["reference"] = msg
		}
	}
	if len(errs) > 0 {
		return Order{}, apperr.Validation("Check the highlighted fields.", errs)
	}
	priority := "standard"
	if in.Priority != nil {
		priority = *in.Priority
	}
	service := 5
	if in.ServiceMinutes != nil {
		service = *in.ServiceMinutes
	}
	notes, recip := "", ""
	if in.Notes != nil {
		notes = strings.TrimSpace(*in.Notes)
	}
	if in.RecipientPlaceholder != nil {
		recip = strings.TrimSpace(*in.RecipientPlaceholder)
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return Order{}, err
	}
	var out Order
	err = s.tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 7101))`, p.WorkspaceID); err != nil {
			return err
		}
		if ref == "" {
			var next int
			err := tx.QueryRow(ctx, `SELECT COALESCE(max(substring(reference FROM '\d+$')::int), 1000) + 1 FROM orders
				WHERE workspace_id = $1 AND reference ~ ('^' || $2 || '-\d+$')`, p.WorkspaceID, ws.Settings.ReferencePrefix).Scan(&next)
			if err != nil {
				return err
			}
			ref = fmt.Sprintf("%s-%d", ws.Settings.ReferencePrefix, next)
		}
		var id string
		err := tx.QueryRow(ctx, `INSERT INTO orders (workspace_id, reference, priority, dropoff_label, dropoff_point, zone_id,
				window_start, window_end, service_minutes, notes, recipient_placeholder, created_by)
			VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($6, $5), 4326)::geography,
				(SELECT z.id FROM zones z WHERE z.workspace_id = $1 AND ST_Covers(z.boundary, ST_SetSRID(ST_MakePoint($6, $5), 4326)::geography) ORDER BY z.code LIMIT 1),
				$7, $8, $9, $10, $11, $12)
			RETURNING id`,
			p.WorkspaceID, ref, priority, strings.TrimSpace(in.Dropoff.Label), round6(in.Dropoff.Lat), round6(in.Dropoff.Lng),
			in.Window.Start.UTC(), in.Window.End.UTC(), service, notes, recip, p.UserID).Scan(&id)
		if isUniqueViolation(err, "orders_workspace_id_reference_key") {
			return apperr.Validation("Reference already in use.", map[string]string{"reference": "Another delivery already uses " + ref + "."})
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, actor_user_id, actor_role, kind, to_status, occurred_at, source, order_version)
			VALUES ($1, $2, $3, $4, 'created', 'pending', now(), 'dashboard', 1)`, p.WorkspaceID, id, p.UserID, p.Role); err != nil {
			return err
		}
		out, err = s.getOrder(ctx, tx, p.WorkspaceID, id, false)
		if err != nil {
			return err
		}
		if err := audit(ctx, tx, p, "order.created", "order", id, "Created "+ref, nil, out); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "order.created", out, emitOpts{})
	})
	return out, err
}

func round6(f float64) float64 { return math.Round(f*1e6) / 1e6 }

func (s *Service) UpdateOrder(ctx context.Context, p Principal, id string, in OrderInput) (Order, error) {
	if !p.IsDispatcher() {
		return Order{}, apperr.Forbidden("Only dispatchers can edit deliveries.")
	}
	if in.ExpectedVersion == nil {
		return Order{}, apperr.Validation("expected_version is required.", map[string]string{"expected_version": "required"})
	}
	if in.Reference != nil {
		return Order{}, apperr.Validation("The reference cannot be changed.", map[string]string{"reference": "immutable"})
	}
	if errs := validateOrderFields(in, s.Now(), false); len(errs) > 0 {
		return Order{}, apperr.Validation("Check the highlighted fields.", errs)
	}
	var out Order
	err := s.tx(ctx, func(tx pgx.Tx) error {
		before, err := s.getOrder(ctx, tx, p.WorkspaceID, id, true)
		if err != nil {
			return err
		}
		if err := checkVersion(before, *in.ExpectedVersion); err != nil {
			return err
		}
		st, _ := domain.ParseStatus(before.Status)
		if st.Terminal() {
			return apperr.Conflict("invalid_state", fmt.Sprintf("A %s delivery cannot be edited.", before.Status))
		}
		if (in.Dropoff != nil || in.Window != nil || in.ServiceMinutes != nil) && !domain.CanEditStop(st) {
			return apperr.Conflict("invalid_state", "The stop location, window and service time are locked once the driver is en route. Reassign or cancel instead.")
		}
		sets := []string{"version = version + 1", "updated_at = now()"}
		args := []any{p.WorkspaceID, id}
		set := func(expr string, v ...any) {
			for _, x := range v {
				args = append(args, x)
				expr = strings.Replace(expr, "?", "$"+strconv.Itoa(len(args)), 1)
			}
			sets = append(sets, expr)
		}
		var changed []string
		if in.Priority != nil && *in.Priority != before.Priority {
			set("priority = ?", *in.Priority)
			changed = append(changed, "priority")
		}
		if in.Notes != nil && strings.TrimSpace(*in.Notes) != before.Notes {
			set("notes = ?", strings.TrimSpace(*in.Notes))
			changed = append(changed, "notes")
		}
		if in.RecipientPlaceholder != nil && strings.TrimSpace(*in.RecipientPlaceholder) != before.RecipientPlaceholder {
			set("recipient_placeholder = ?", strings.TrimSpace(*in.RecipientPlaceholder))
			changed = append(changed, "recipient")
		}
		if in.ServiceMinutes != nil && *in.ServiceMinutes != before.ServiceMinutes {
			set("service_minutes = ?", *in.ServiceMinutes)
			changed = append(changed, "service time")
		}
		if in.Window != nil && (!in.Window.Start.Equal(before.Window.Start) || !in.Window.End.Equal(before.Window.End)) {
			set("window_start = ?, window_end = ?", in.Window.Start.UTC(), in.Window.End.UTC())
			changed = append(changed, "window")
		}
		if in.Dropoff != nil && (in.Dropoff.Label != before.Dropoff.Label || in.Dropoff.Lat != before.Dropoff.Lat || in.Dropoff.Lng != before.Dropoff.Lng) {
			set("dropoff_label = ?, dropoff_point = ST_SetSRID(ST_MakePoint(?, ?), 4326)::geography",
				strings.TrimSpace(in.Dropoff.Label), round6(in.Dropoff.Lng), round6(in.Dropoff.Lat))
			changed = append(changed, "drop-off")
		}
		if len(changed) == 0 {
			out = before
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE orders SET `+strings.Join(sets, ", ")+` WHERE workspace_id = $1 AND id = $2`, args...); err != nil {
			return err
		}
		// Re-derive the zone from the new point in a second statement (an UPDATE's subqueries see
		// the row as it was before the statement).
		if in.Dropoff != nil {
			if _, err := tx.Exec(ctx, `UPDATE orders o SET zone_id = (SELECT z.id FROM zones z WHERE z.workspace_id = o.workspace_id AND ST_Covers(z.boundary, o.dropoff_point) ORDER BY z.code LIMIT 1)
				WHERE o.workspace_id = $1 AND o.id = $2`, p.WorkspaceID, id); err != nil {
				return err
			}
		}
		out, err = s.getOrder(ctx, tx, p.WorkspaceID, id, false)
		if err != nil {
			return err
		}
		summary := "Edited " + strings.Join(changed, ", ")
		if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, actor_user_id, actor_role, kind, note, occurred_at, source, order_version)
			VALUES ($1, $2, $3, $4, 'edited', $5, now(), 'dashboard', $6)`, p.WorkspaceID, id, p.UserID, p.Role, summary, out.Version); err != nil {
			return err
		}
		if err := audit(ctx, tx, p, "order.updated", "order", id, summary+" on "+out.Reference, before, out); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "order.updated", out, emitOpts{Drivers: driverIDs(out.AssignedDriver)})
	})
	return out, err
}

func driverIDs(refs ...*DriverRef) []string {
	var out []string
	seen := map[string]bool{}
	for _, r := range refs {
		if r != nil && !seen[r.ID] {
			out = append(out, r.ID)
			seen[r.ID] = true
		}
	}
	return out
}

func checkVersion(o Order, expected int) error {
	if o.Version != expected {
		return apperr.New(http.StatusConflict, "version_conflict",
			fmt.Sprintf("%s changed since you loaded it (now version %d, you had %d). Review the latest state and try again.", o.Reference, o.Version, expected)).
			With("current_version", o.Version).With("order", o)
	}
	return nil
}
