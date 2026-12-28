package app

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/geo"
	"github.com/Omar-Azhari/dispatch/api/internal/routing"
)

type RouteStart struct {
	Label  string    `json:"label"`
	Lat    float64   `json:"lat"`
	Lng    float64   `json:"lng"`
	Basis  string    `json:"basis"` // live_position | shift_start
	At     time.Time `json:"at"`
	Detail string    `json:"detail"`
}

type RouteAssumptions struct {
	Source      routing.Source `json:"source"`
	OpenRoute   bool           `json:"open_route"`
	ServiceRule string         `json:"service_rule"`
	WindowRule  string         `json:"window_rule"`
	ShiftEnd    *time.Time     `json:"shift_end"`
	Optimality  string         `json:"optimality"`
}

type PlanVariant struct {
	Label      string               `json:"label"`
	Algorithm  string               `json:"algorithm"`
	Schedule   routing.Schedule     `json:"schedule"`
	Unassigned []routing.Unassigned `json:"unassigned"`
	Summary    routing.Summary      `json:"summary"`
	Steps      []string             `json:"steps,omitempty"`
	OrderIDs   []string             `json:"order_ids"`
}

type RouteProposal struct {
	DriverID    string           `json:"driver_id"`
	DriverName  string           `json:"driver_name"`
	Start       RouteStart       `json:"start"`
	Assumptions RouteAssumptions `json:"assumptions"`
	Baseline    PlanVariant      `json:"baseline"`
	Proposed    PlanVariant      `json:"proposed"`
	DeltaM      float64          `json:"distance_delta_m"`
	DeltaS      float64          `json:"duration_delta_s"`
	ComputedAt  time.Time        `json:"computed_at"`
	StopCount   int              `json:"stop_count"`
}

type RoutePlan struct {
	ID             string                  `json:"id"`
	DriverID       string                  `json:"driver_id"`
	Version        int                     `json:"version"`
	Status         string                  `json:"status"`
	Origin         string                  `json:"origin"`
	Algorithm      string                  `json:"algorithm"`
	RoutingSource  json.RawMessage         `json:"routing_source"`
	Assumptions    json.RawMessage         `json:"assumptions"`
	Stops          []routing.ScheduledStop `json:"stops"`
	Unassigned     []routing.Unassigned    `json:"unassigned"`
	Comparison     json.RawMessage         `json:"comparison"`
	TotalDistanceM int                     `json:"total_distance_m"`
	TotalDurationS int                     `json:"total_duration_s"`
	StartAt        time.Time               `json:"start_at"`
	CreatedBy      *string                 `json:"created_by"`
	CreatedAt      time.Time               `json:"created_at"`
	Stale          bool                    `json:"stale"`
	StaleReasons   []string                `json:"stale_reasons"`
}

type planContext struct {
	ws           Workspace
	driver       string
	name         string
	problem      routing.Problem
	byID         map[string]Order
	start        RouteStart
	shiftEnd     *time.Time
	defaultOrder []string
}

// loadPlanContext gathers the driver's active stops, start position and shift limit.
func (s *Service) loadPlanContext(ctx context.Context, p Principal, driverID string, startAt *time.Time) (planContext, error) {
	var pc planContext
	if _, err := uuid.Parse(driverID); err != nil {
		return pc, apperr.NotFound("driver")
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return pc, err
	}
	pc.ws, pc.driver = ws, driverID
	if err := s.DB.QueryRow(ctx, `SELECT display_name FROM drivers WHERE workspace_id = $1 AND id = $2`, p.WorkspaceID, driverID).Scan(&pc.name); err != nil {
		return pc, notFound(err, "driver")
	}
	now := s.Now()
	sh, err := currentShift(ctx, s.DB, p.WorkspaceID, driverID, now)
	if err != nil {
		return pc, err
	}
	if sh == nil {
		return pc, apperr.Conflict("no_shift", pc.name+" has no active or upcoming shift to plan.")
	}
	pc.shiftEnd = &sh.EndsAt

	at := now
	if sh.StartsAt.After(at) {
		at = sh.StartsAt
	}
	if startAt != nil && !startAt.IsZero() {
		at = *startAt
	}
	pc.start = RouteStart{Label: sh.StartLabel, Lat: sh.StartLat, Lng: sh.StartLng, Basis: "shift_start", At: at,
		Detail: "shift start location"}
	var pAt *time.Time
	var pLat, pLng *float64
	_ = s.DB.QueryRow(ctx, `SELECT recorded_at, ST_Y(point::geometry), ST_X(point::geometry) FROM driver_positions WHERE driver_id = $1 AND workspace_id = $2`,
		driverID, p.WorkspaceID).Scan(&pAt, &pLat, &pLng)
	if pAt != nil && now.Sub(*pAt) <= time.Duration(ws.Settings.StaleAfterS)*time.Second {
		pc.start = RouteStart{Label: "Latest position", Lat: *pLat, Lng: *pLng, Basis: "live_position", At: at,
			Detail: fmt.Sprintf("reported %d s ago", int(now.Sub(*pAt).Seconds()))}
	} else if pAt != nil {
		pc.start.Detail = fmt.Sprintf("shift start location; the latest position is %s old, past the %d s freshness limit", now.Sub(*pAt).Round(time.Second), ws.Settings.StaleAfterS)
	}

	rows, err := s.DB.Query(ctx, `SELECT `+orderColumns+orderFrom+` WHERE o.workspace_id = $1 AND o.assigned_driver_id = $2
		AND o.status IN ('assigned', 'en_route', 'arrived') ORDER BY
		(SELECT a.assigned_at FROM assignments a WHERE a.order_id = o.id AND a.ended_at IS NULL), o.window_start`, p.WorkspaceID, driverID)
	if err != nil {
		return pc, err
	}
	orders, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Order, error) { return scanOrder(r) })
	if err != nil {
		return pc, err
	}
	pc.byID = map[string]Order{}
	startPhrase := pc.start.Label // used mid-sentence in infeasibility reasons
	if pc.start.Basis == "live_position" {
		startPhrase = "the driver's latest position"
	}
	pc.problem = routing.Problem{Start: geo.Point{Lat: pc.start.Lat, Lng: pc.start.Lng}, StartLabel: startPhrase, StartAt: at,
		ShiftEnd: sh.EndsAt, Location: ws.Location}
	for _, o := range orders {
		pc.byID[o.ID] = o
		pc.problem.Stops = append(pc.problem.Stops, routing.Stop{ID: o.ID, Reference: o.Reference, Label: o.Dropoff.Label,
			Point: geo.Point{Lat: o.Dropoff.Lat, Lng: o.Dropoff.Lng}, WindowStart: o.Window.Start, WindowEnd: o.Window.End,
			Service: time.Duration(o.ServiceMinutes) * time.Minute})
		if (o.Status == "en_route" || o.Status == "arrived") && pc.problem.PinnedFirst == "" {
			pc.problem.PinnedFirst = o.ID
		}
		pc.defaultOrder = append(pc.defaultOrder, o.ID)
	}
	// Prefer the saved plan's order as the baseline, with any new stops appended.
	if plan, err := s.activePlan(ctx, s.DB, ws, driverID); err == nil && plan != nil {
		var ordered []string
		seen := map[string]bool{}
		for _, st := range plan.Stops {
			if _, ok := pc.byID[st.StopID]; ok && !seen[st.StopID] {
				ordered = append(ordered, st.StopID)
				seen[st.StopID] = true
			}
		}
		for _, id := range pc.defaultOrder {
			if !seen[id] {
				ordered = append(ordered, id)
			}
		}
		pc.defaultOrder = ordered
	}
	return pc, nil
}

func (pc planContext) indexOrder(ids []string) ([]int, error) {
	pos := map[string]int{}
	for i, st := range pc.problem.Stops {
		pos[st.ID] = i
	}
	var out []int
	seen := map[int]bool{}
	for _, id := range ids {
		i, ok := pos[id]
		if !ok {
			return nil, apperr.Validation("The route contains a stop that is not an active delivery for this driver.", map[string]string{"order_ids": id})
		}
		if seen[i] {
			return nil, apperr.Validation("A stop appears twice.", map[string]string{"order_ids": id})
		}
		seen[i] = true
		out = append(out, i)
	}
	return out, nil
}

func (s *Service) assumptions(pc planContext, src routing.Source) RouteAssumptions {
	return RouteAssumptions{
		Source:      src,
		OpenRoute:   true,
		ServiceRule: "Service time per stop comes from the order (default 5 min).",
		WindowRule:  "Service must start inside the window; arriving early means waiting until it opens.",
		ShiftEnd:    pc.shiftEnd,
		Optimality:  "Heuristic (nearest neighbour, 2-opt, insertion repair). Not guaranteed optimal.",
	}
}

func ids(p routing.Problem, order []int) []string {
	out := make([]string, len(order))
	for i, idx := range order {
		out[i] = p.Stops[idx].ID
	}
	return out
}

// ProposeRoute computes a heuristic plan for the driver's active stops and compares it with the
// current order (the saved plan, or assignment order).
func (s *Service) ProposeRoute(ctx context.Context, p Principal, driverID string, startAt *time.Time) (RouteProposal, error) {
	var out RouteProposal
	if !p.CanRead() {
		return out, apperr.Forbidden("Not allowed.")
	}
	pc, err := s.loadPlanContext(ctx, p, driverID, startAt)
	if err != nil {
		return out, err
	}
	m, src, err := s.estimator(pc.ws.Settings).Matrix(ctx, pc.problem.Points())
	if err != nil {
		return out, err
	}
	baseIdx, err := pc.indexOrder(pc.defaultOrder)
	if err != nil {
		return out, err
	}
	base := routing.Evaluate(pc.problem, m, baseIdx)
	res := routing.Solve(pc.problem, m, routing.DefaultOptions)
	out = RouteProposal{DriverID: driverID, DriverName: pc.name, Start: pc.start, Assumptions: s.assumptions(pc, src),
		ComputedAt: s.Now(), StopCount: len(pc.problem.Stops)}
	out.Baseline = PlanVariant{Label: "Current order", Algorithm: "as_assigned", Schedule: base, Unassigned: []routing.Unassigned{},
		Summary: routing.Summarize("Current order", base, 0), OrderIDs: ids(pc.problem, baseIdx)}
	if res.Unassigned == nil {
		res.Unassigned = []routing.Unassigned{}
	}
	out.Proposed = PlanVariant{Label: "Proposed", Algorithm: res.Algorithm, Schedule: res.Schedule, Unassigned: res.Unassigned,
		Summary: routing.Summarize("Proposed", res.Schedule, len(res.Unassigned)), Steps: res.Steps, OrderIDs: ids(pc.problem, res.Order)}
	out.DeltaM = res.Schedule.TotalDistanceM - base.TotalDistanceM
	out.DeltaS = res.Schedule.TotalDurationS - base.TotalDurationS
	return out, nil
}

type EvaluateInput struct {
	OrderIDs []string   `json:"order_ids"`
	StartAt  *time.Time `json:"start_at"`
}

// EvaluateRoute scores a manual order without dropping anything, reporting lateness instead.
func (s *Service) EvaluateRoute(ctx context.Context, p Principal, driverID string, in EvaluateInput) (PlanVariant, error) {
	var out PlanVariant
	if !p.CanRead() {
		return out, apperr.Forbidden("Not allowed.")
	}
	pc, err := s.loadPlanContext(ctx, p, driverID, in.StartAt)
	if err != nil {
		return out, err
	}
	idx, err := pc.indexOrder(in.OrderIDs)
	if err != nil {
		return out, err
	}
	if pc.problem.PinnedFirst != "" && len(idx) > 0 && pc.problem.Stops[idx[0]].ID != pc.problem.PinnedFirst {
		return out, apperr.Validation("The stop the driver is already travelling to must stay first.", map[string]string{"order_ids": pc.byID[pc.problem.PinnedFirst].Reference})
	}
	m, _, err := s.estimator(pc.ws.Settings).Matrix(ctx, pc.problem.Points())
	if err != nil {
		return out, err
	}
	sched := routing.Evaluate(pc.problem, m, idx)
	var left []routing.Unassigned
	in2 := map[string]bool{}
	for _, id := range in.OrderIDs {
		in2[id] = true
	}
	for _, st := range pc.problem.Stops {
		if !in2[st.ID] {
			left = append(left, routing.Unassigned{StopID: st.ID, Reference: st.Reference, Code: "left_out", Reason: "Left out of this manual order."})
		}
	}
	if left == nil {
		left = []routing.Unassigned{}
	}
	return PlanVariant{Label: "Manual order", Algorithm: "manual", Schedule: sched, Unassigned: left,
		Summary: routing.Summarize("Manual order", sched, len(left)), OrderIDs: in.OrderIDs}, nil
}

type SaveRouteInput struct {
	OrderIDs []string `json:"order_ids"`
	Origin   string   `json:"origin"` // proposed | manual
}

// SaveRoute stores a new plan version for the driver and supersedes the previous one.
func (s *Service) SaveRoute(ctx context.Context, p Principal, driverID string, in SaveRouteInput) (RoutePlan, error) {
	var out RoutePlan
	if !p.IsDispatcher() {
		return out, apperr.Forbidden("Only dispatchers can save routes.")
	}
	if in.Origin != "proposed" && in.Origin != "manual" {
		return out, apperr.Validation("origin must be proposed or manual.", map[string]string{"origin": in.Origin})
	}
	if len(in.OrderIDs) == 0 {
		return out, apperr.Validation("A route needs at least one stop.", map[string]string{"order_ids": "required"})
	}
	pc, err := s.loadPlanContext(ctx, p, driverID, nil)
	if err != nil {
		return out, err
	}
	idx, err := pc.indexOrder(in.OrderIDs)
	if err != nil {
		return out, err
	}
	m, src, err := s.estimator(pc.ws.Settings).Matrix(ctx, pc.problem.Points())
	if err != nil {
		return out, err
	}
	sched := routing.Evaluate(pc.problem, m, idx)
	baseIdx, _ := pc.indexOrder(pc.defaultOrder)
	base := routing.Evaluate(pc.problem, m, baseIdx)
	var left []routing.Unassigned
	chosen := map[string]bool{}
	for _, id := range in.OrderIDs {
		chosen[id] = true
	}
	for _, st := range pc.problem.Stops {
		if !chosen[st.ID] {
			left = append(left, routing.Unassigned{StopID: st.ID, Reference: st.Reference, Code: "left_out", Reason: "Not included when the plan was saved."})
		}
	}
	if left == nil {
		left = []routing.Unassigned{}
	}
	algorithm := "manual"
	if in.Origin == "proposed" {
		algorithm = "nearest_neighbour+2opt+insertion_repair"
	}
	assumptions, _ := json.Marshal(s.assumptions(pc, src))
	srcJSON, _ := json.Marshal(src)
	stopsJSON, _ := json.Marshal(sched.Stops)
	leftJSON, _ := json.Marshal(left)
	cmp, _ := json.Marshal(map[string]any{"baseline": routing.Summarize("Before save", base, 0), "saved": routing.Summarize("Saved", sched, len(left))})
	err = s.tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 7202))`, driverID); err != nil {
			return err
		}
		var next int
		if err := tx.QueryRow(ctx, `SELECT COALESCE(max(version), 0) + 1 FROM route_plans WHERE driver_id = $1`, driverID).Scan(&next); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE route_plans SET status = 'superseded' WHERE driver_id = $1 AND status = 'active'`, driverID); err != nil {
			return err
		}
		var id string
		err := tx.QueryRow(ctx, `INSERT INTO route_plans (workspace_id, driver_id, version, status, origin, algorithm, routing_source, assumptions, stops, unassigned, comparison,
				total_distance_m, total_duration_s, start_at, created_by)
			VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
			p.WorkspaceID, driverID, next, in.Origin, algorithm, src.Kind, assumptions, stopsJSON, leftJSON, cmp,
			int(sched.TotalDistanceM), int(sched.TotalDurationS), pc.problem.StartAt, p.UserID).Scan(&id)
		if err != nil {
			return err
		}
		plan, err := s.activePlan(ctx, tx, pc.ws, driverID)
		if err != nil {
			return err
		}
		out = *plan
		out.RoutingSource = srcJSON
		if err := audit(ctx, tx, p, "route.saved", "driver", driverID,
			fmt.Sprintf("Saved route v%d for %s: %d stops, %s estimated, %d late", next, pc.name, len(sched.Stops), fmtKm(sched.TotalDistanceM), sched.LateCount), nil,
			map[string]any{"version": next, "origin": in.Origin, "order_ids": in.OrderIDs}); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "route.updated", map[string]any{"driver_id": driverID, "plan": out}, emitOpts{Drivers: []string{driverID}})
	})
	return out, err
}

// activePlan loads the driver's active plan and flags it stale when the set of active stops has
// changed since it was saved.
func (s *Service) activePlan(ctx context.Context, q querier, ws Workspace, driverID string) (*RoutePlan, error) {
	var rp RoutePlan
	var stops, left []byte
	var src string
	err := q.QueryRow(ctx, `SELECT id, driver_id, version, status, origin, algorithm, routing_source, assumptions, stops, unassigned, comparison,
			total_distance_m, total_duration_s, start_at, (SELECT display_name FROM users u WHERE u.id = created_by), created_at
		FROM route_plans WHERE workspace_id = $1 AND driver_id = $2 AND status = 'active'`, ws.ID, driverID).
		Scan(&rp.ID, &rp.DriverID, &rp.Version, &rp.Status, &rp.Origin, &rp.Algorithm, &src, &rp.Assumptions, &stops, &left, &rp.Comparison,
			&rp.TotalDistanceM, &rp.TotalDurationS, &rp.StartAt, &rp.CreatedBy, &rp.CreatedAt)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rp.RoutingSource, _ = json.Marshal(map[string]string{"kind": src})
	_ = json.Unmarshal(stops, &rp.Stops)
	_ = json.Unmarshal(left, &rp.Unassigned)
	if rp.Unassigned == nil {
		rp.Unassigned = []routing.Unassigned{}
	}
	rows, err := q.Query(ctx, `SELECT id::text, reference, status FROM orders WHERE workspace_id = $1 AND assigned_driver_id = $2
		AND (status IN ('assigned', 'en_route', 'arrived') OR updated_at >= $3)`, ws.ID, driverID, rp.CreatedAt)
	if err != nil {
		return nil, err
	}
	active := map[string]string{}
	refs := map[string]string{}
	for rows.Next() {
		var id, ref, st string
		if err := rows.Scan(&id, &ref, &st); err != nil {
			rows.Close()
			return nil, err
		}
		active[id], refs[id] = st, ref
	}
	rows.Close()
	inPlan := map[string]bool{}
	rp.StaleReasons = []string{}
	for _, st := range rp.Stops {
		inPlan[st.StopID] = true
		if _, ok := active[st.StopID]; !ok {
			rp.StaleReasons = append(rp.StaleReasons, st.Reference+" is no longer assigned to this driver.")
		}
	}
	var added []string
	for id, st := range active {
		if !inPlan[id] && (st == "assigned" || st == "en_route" || st == "arrived") {
			added = append(added, refs[id])
		}
	}
	sort.Strings(added)
	for _, ref := range added {
		rp.StaleReasons = append(rp.StaleReasons, ref+" was assigned after this plan was saved.")
	}
	rp.Stale = len(rp.StaleReasons) > 0
	return &rp, nil
}

func (s *Service) RouteHistory(ctx context.Context, p Principal, driverID string) ([]RoutePlan, error) {
	if !p.CanRead() {
		return nil, apperr.Forbidden("Not allowed.")
	}
	if _, err := uuid.Parse(driverID); err != nil {
		return nil, apperr.NotFound("driver")
	}
	rows, err := s.DB.Query(ctx, `SELECT id, driver_id, version, status, origin, algorithm, routing_source, total_distance_m, total_duration_s, start_at,
			(SELECT display_name FROM users u WHERE u.id = created_by), created_at, jsonb_array_length(stops), jsonb_array_length(unassigned)
		FROM route_plans WHERE workspace_id = $1 AND driver_id = $2 ORDER BY version DESC LIMIT 20`, p.WorkspaceID, driverID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (RoutePlan, error) {
		var rp RoutePlan
		var src string
		var nStops, nLeft int
		err := r.Scan(&rp.ID, &rp.DriverID, &rp.Version, &rp.Status, &rp.Origin, &rp.Algorithm, &src, &rp.TotalDistanceM, &rp.TotalDurationS,
			&rp.StartAt, &rp.CreatedBy, &rp.CreatedAt, &nStops, &nLeft)
		rp.RoutingSource, _ = json.Marshal(map[string]any{"kind": src, "stops": nStops, "unassigned": nLeft})
		rp.Stops = []routing.ScheduledStop{}
		rp.Unassigned = []routing.Unassigned{}
		rp.StaleReasons = []string{}
		return rp, err
	})
}
