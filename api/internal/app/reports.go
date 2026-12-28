package app

import (
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
)

type DayStats struct {
	Date      string   `json:"date"`
	Delivered int      `json:"delivered"`
	Failed    int      `json:"failed"`
	Cancelled int      `json:"cancelled"`
	OnTime    int      `json:"on_time"`
	OnTimePct *float64 `json:"on_time_pct"`
}

type DriverStats struct {
	DriverID          string   `json:"driver_id"`
	DisplayName       string   `json:"display_name"`
	Delivered         int      `json:"delivered"`
	Failed            int      `json:"failed"`
	OnTime            int      `json:"on_time"`
	OnTimePct         *float64 `json:"on_time_pct"`
	ShiftMinutes      int      `json:"shift_minutes"`
	RecordedDistanceM float64  `json:"recorded_distance_m"`
	PlannedDistanceM  int      `json:"planned_distance_m"`
	Fixes             int      `json:"fixes"`
}

type ReasonCount struct {
	Reason string `json:"reason"`
	Count  int    `json:"count"`
}

type Report struct {
	From        string            `json:"from"`
	To          string            `json:"to"`
	Timezone    string            `json:"timezone"`
	Totals      DayStats          `json:"totals"`
	ByDay       []DayStats        `json:"by_day"`
	ByDriver    []DriverStats     `json:"by_driver"`
	Failures    []ReasonCount     `json:"failure_reasons"`
	Conflicts   int               `json:"conflicts"`
	Definitions map[string]string `json:"definitions"`
	GeneratedAt time.Time         `json:"generated_at"`
}

func pct(n, d int) *float64 {
	if d == 0 {
		return nil
	}
	v := float64(n) / float64(d) * 100
	return &v
}

func (s *Service) parseRange(ws Workspace, from, to string) (time.Time, time.Time, string, string, error) {
	now := s.Now().In(ws.Location)
	if to == "" {
		to = now.Format("2006-01-02")
	}
	if from == "" {
		from = now.AddDate(0, 0, -6).Format("2006-01-02")
	}
	if !dayPattern.MatchString(from) || !dayPattern.MatchString(to) {
		return time.Time{}, time.Time{}, "", "", apperr.Validation("Dates must be YYYY-MM-DD.", map[string]string{"from": from, "to": to})
	}
	f, err1 := time.ParseInLocation("2006-01-02", from, ws.Location)
	t, err2 := time.ParseInLocation("2006-01-02", to, ws.Location)
	if err1 != nil || err2 != nil || t.Before(f) {
		return time.Time{}, time.Time{}, "", "", apperr.Validation("Invalid date range.", map[string]string{"from": from, "to": to})
	}
	// Count calendar days, not elapsed hours: a range crossing a DST change is an hour short or long.
	if f.AddDate(0, 0, 92).Before(t) {
		return time.Time{}, time.Time{}, "", "", apperr.Validation("Reports cover at most 92 days.", map[string]string{"to": to})
	}
	// Use AddDate on local midnight so days crossing a DST change are 23 or 25 hours long.
	return f, t.AddDate(0, 0, 1), from, to, nil
}

// Report aggregates outcomes for a date range in the workspace timezone. An order counts on the
// day it reached its terminal state. On time means delivered_at within [window_start, window_end].
func (s *Service) Report(ctx context.Context, p Principal, from, to string) (Report, error) {
	var r Report
	if !p.CanRead() {
		return r, apperr.Forbidden("Not allowed.")
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return r, err
	}
	start, end, f, t, err := s.parseRange(ws, from, to)
	if err != nil {
		return r, err
	}
	r.From, r.To, r.Timezone, r.GeneratedAt = f, t, ws.Timezone, s.Now()
	r.Definitions = map[string]string{
		"on_time":           "Delivered at or after the window start and at or before the window end. Undelivered orders are excluded from the denominator.",
		"day":               "Calendar day in " + ws.Timezone + " on which the order reached delivered, failed or cancelled.",
		"recorded_distance": "Sum of straight segments between consecutive recorded positions within each shift. In the demo these positions are simulated.",
		"planned_distance":  "Total of the driver's saved route plans created in the range: straight-line estimate × detour factor, not road distance.",
		"shift_minutes":     "Time between shift start and end (or now, for an active shift) for shifts started in the range.",
	}
	byDay := map[string]*DayStats{}
	for d := start; d.Before(end); d = d.AddDate(0, 0, 1) {
		k := d.Format("2006-01-02")
		byDay[k] = &DayStats{Date: k}
		r.ByDay = append(r.ByDay, DayStats{Date: k})
	}
	rows, err := s.DB.Query(ctx, `SELECT status, to_char(COALESCE(delivered_at, failed_at, cancelled_at) AT TIME ZONE $4, 'YYYY-MM-DD'),
			delivered_at IS NOT NULL AND delivered_at BETWEEN window_start AND window_end, failure_reason
		FROM orders WHERE workspace_id = $1 AND status IN ('delivered', 'failed', 'cancelled')
		AND COALESCE(delivered_at, failed_at, cancelled_at) >= $2 AND COALESCE(delivered_at, failed_at, cancelled_at) < $3`,
		p.WorkspaceID, start.UTC(), end.UTC(), ws.Timezone)
	if err != nil {
		return r, err
	}
	reasons := map[string]int{}
	for rows.Next() {
		var status, day string
		var onTime bool
		var reason *string
		if err := rows.Scan(&status, &day, &onTime, &reason); err != nil {
			rows.Close()
			return r, err
		}
		d := byDay[day]
		if d == nil {
			continue
		}
		switch status {
		case "delivered":
			d.Delivered++
			r.Totals.Delivered++
			if onTime {
				d.OnTime++
				r.Totals.OnTime++
			}
		case "failed":
			d.Failed++
			r.Totals.Failed++
			if reason != nil {
				reasons[*reason]++
			}
		case "cancelled":
			d.Cancelled++
			r.Totals.Cancelled++
		}
	}
	rows.Close()
	for i := range r.ByDay {
		d := byDay[r.ByDay[i].Date]
		d.OnTimePct = pct(d.OnTime, d.Delivered)
		r.ByDay[i] = *d
	}
	r.Totals.OnTimePct = pct(r.Totals.OnTime, r.Totals.Delivered)
	for _, reason := range []string{"recipient_unavailable", "access_issue", "address_issue", "refused", "damaged", "unsafe_location", "vehicle_issue", "other"} {
		if reasons[reason] > 0 {
			r.Failures = append(r.Failures, ReasonCount{Reason: reason, Count: reasons[reason]})
		}
	}
	if r.Failures == nil {
		r.Failures = []ReasonCount{}
	}

	rows, err = s.DB.Query(ctx, `SELECT d.id, d.display_name,
			count(*) FILTER (WHERE o.status = 'delivered'),
			count(*) FILTER (WHERE o.status = 'failed'),
			count(*) FILTER (WHERE o.status = 'delivered' AND o.delivered_at BETWEEN o.window_start AND o.window_end),
			COALESCE((SELECT sum(EXTRACT(EPOCH FROM (COALESCE(sh.ended_at, LEAST(now(), sh.ends_at)) - sh.started_at)) / 60)::int FROM shifts sh
				WHERE sh.driver_id = d.id AND sh.started_at >= $2 AND sh.started_at < $3), 0),
			COALESCE((SELECT sum(seg) FROM (SELECT ST_Distance(e.point, lag(e.point) OVER (PARTITION BY e.shift_id ORDER BY e.recorded_at)) AS seg
				FROM driver_location_events e WHERE e.driver_id = d.id AND e.recorded_at >= $2 AND e.recorded_at < $3) x), 0),
			COALESCE((SELECT sum(rp.total_distance_m) FROM route_plans rp WHERE rp.driver_id = d.id AND rp.created_at >= $2 AND rp.created_at < $3 AND rp.status = 'active'), 0)::int,
			(SELECT count(*) FROM driver_location_events e WHERE e.driver_id = d.id AND e.recorded_at >= $2 AND e.recorded_at < $3)
		FROM drivers d
		LEFT JOIN orders o ON o.assigned_driver_id = d.id AND o.status IN ('delivered', 'failed')
			AND COALESCE(o.delivered_at, o.failed_at) >= $2 AND COALESCE(o.delivered_at, o.failed_at) < $3
		WHERE d.workspace_id = $1 GROUP BY d.id, d.display_name ORDER BY d.display_name`, p.WorkspaceID, start.UTC(), end.UTC())
	if err != nil {
		return r, err
	}
	r.ByDriver, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (DriverStats, error) {
		var d DriverStats
		err := row.Scan(&d.DriverID, &d.DisplayName, &d.Delivered, &d.Failed, &d.OnTime, &d.ShiftMinutes, &d.RecordedDistanceM, &d.PlannedDistanceM, &d.Fixes)
		d.OnTimePct = pct(d.OnTime, d.Delivered)
		return d, err
	})
	if err != nil {
		return r, err
	}
	err = s.DB.QueryRow(ctx, `SELECT count(*) FROM sync_conflicts WHERE workspace_id = $1 AND detected_at >= $2 AND detected_at < $3`,
		p.WorkspaceID, start.UTC(), end.UTC()).Scan(&r.Conflicts)
	return r, err
}

// ExportOrdersCSV writes terminal orders in the range as CSV. Values that could be read as
// spreadsheet formulas are prefixed with an apostrophe.
func (s *Service) ExportOrdersCSV(ctx context.Context, p Principal, from, to string, w io.Writer) error {
	if !p.CanRead() {
		return apperr.Forbidden("Not allowed.")
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return err
	}
	start, end, _, _, err := s.parseRange(ws, from, to)
	if err != nil {
		return err
	}
	rows, err := s.DB.Query(ctx, `SELECT `+orderColumns+orderFrom+` WHERE o.workspace_id = $1 AND o.status IN ('delivered', 'failed', 'cancelled')
		AND COALESCE(o.delivered_at, o.failed_at, o.cancelled_at) >= $2 AND COALESCE(o.delivered_at, o.failed_at, o.cancelled_at) < $3
		ORDER BY COALESCE(o.delivered_at, o.failed_at, o.cancelled_at)`, p.WorkspaceID, start.UTC(), end.UTC())
	if err != nil {
		return err
	}
	defer rows.Close()
	cw := csv.NewWriter(w)
	_ = cw.Write([]string{"reference", "status", "priority", "dropoff_label", "lat", "lng", "window_start_local", "window_end_local",
		"completed_at_local", "on_time", "driver", "failure_reason", "cancel_reason", "attempt"})
	loc := ws.Location
	for rows.Next() {
		o, err := scanOrder(rows)
		if err != nil {
			return err
		}
		completed := ""
		for _, t := range []*time.Time{o.DeliveredAt, o.FailedAt, o.CancelledAt} {
			if t != nil {
				completed = t.In(loc).Format(time.RFC3339)
			}
		}
		onTime := ""
		if o.OnTime != nil {
			onTime = strconv.FormatBool(*o.OnTime)
		}
		driver := ""
		if o.AssignedDriver != nil {
			driver = o.AssignedDriver.DisplayName
		}
		_ = cw.Write([]string{safeCSV(o.Reference), o.Status, o.Priority, safeCSV(o.Dropoff.Label),
			fmt.Sprintf("%.5f", o.Dropoff.Lat), fmt.Sprintf("%.5f", o.Dropoff.Lng),
			o.Window.Start.In(loc).Format(time.RFC3339), o.Window.End.In(loc).Format(time.RFC3339), completed, onTime,
			safeCSV(driver), deref(o.FailureReason), deref(o.CancelReason), strconv.Itoa(o.Attempt)})
	}
	cw.Flush()
	return cw.Error()
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func safeCSV(s string) string {
	if s != "" && strings.ContainsRune("=+-@\t\r", rune(s[0])) {
		return "'" + s
	}
	return s
}

// ---- history ----

type HistoryPage struct {
	Items      []AuditEntry `json:"items"`
	NextBefore *int64       `json:"next_before"`
}

// History pages through the audit log newest first using keyset pagination on id.
func (s *Service) History(ctx context.Context, p Principal, action string, before int64, limit int) (HistoryPage, error) {
	var out HistoryPage
	if !p.CanRead() {
		return out, apperr.Forbidden("Not allowed.")
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	args := []any{p.WorkspaceID, limit + 1}
	cond := ""
	if before > 0 {
		args = append(args, before)
		cond += fmt.Sprintf(" AND a.id < $%d", len(args))
	}
	if action != "" {
		if len(action) > 40 {
			return out, apperr.Validation("Invalid action filter.", nil)
		}
		args = append(args, action+"%")
		cond += fmt.Sprintf(" AND a.action LIKE $%d", len(args))
	}
	rows, err := s.DB.Query(ctx, `SELECT a.id, a.action, a.entity_type, a.entity_id, a.summary, u.display_name, a.actor_role, a.correlation_id, a.created_at
		FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.workspace_id = $1`+cond+` ORDER BY a.id DESC LIMIT $2`, args...)
	if err != nil {
		return out, err
	}
	out.Items, err = pgx.CollectRows(rows, scanAudit)
	if err != nil {
		return out, err
	}
	if len(out.Items) > limit {
		out.Items = out.Items[:limit]
		next := out.Items[limit-1].ID
		out.NextBefore = &next
	}
	if out.Items == nil {
		out.Items = []AuditEntry{}
	}
	return out, nil
}
