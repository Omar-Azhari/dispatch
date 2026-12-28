package app

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/domain"
)

type Vehicle struct {
	Label         string `json:"label"`
	Kind          string `json:"kind"`
	CapacityUnits int    `json:"capacity_units"`
}

type Position struct {
	DriverID   string    `json:"driver_id"`
	Lat        float64   `json:"lat"`
	Lng        float64   `json:"lng"`
	RecordedAt time.Time `json:"recorded_at"`
	AccuracyM  *float32  `json:"accuracy_m"`
	Source     string    `json:"source"`
	AgeS       int       `json:"age_s"`
	Freshness  string    `json:"freshness"`
}

type Workload struct {
	Active         int `json:"active"`
	DeliveredToday int `json:"delivered_today"`
	FailedToday    int `json:"failed_today"`
}

type Driver struct {
	ID                 string    `json:"id"`
	DisplayName        string    `json:"display_name"`
	ContactPlaceholder string    `json:"contact_placeholder"`
	Availability       string    `json:"availability"`
	Vehicle            *Vehicle  `json:"vehicle"`
	HasLogin           bool      `json:"has_login"`
	Shift              *Shift    `json:"shift"`
	Position           *Position `json:"position"`
	Workload           Workload  `json:"workload"`
	AppOnline          bool      `json:"app_online"`
}

func startOfDay(now time.Time, loc *time.Location) time.Time {
	l := now.In(loc)
	return time.Date(l.Year(), l.Month(), l.Day(), 0, 0, 0, 0, loc)
}

func (s *Service) listDrivers(ctx context.Context, q querier, ws Workspace, onlyID string) ([]Driver, error) {
	now := s.Now()
	day := startOfDay(now, ws.Location)
	sql := `SELECT d.id, d.display_name, d.contact_placeholder, d.availability, d.user_id IS NOT NULL,
			v.label, v.kind, v.capacity_units,
			dp.recorded_at, ST_Y(dp.point::geometry), ST_X(dp.point::geometry), dp.accuracy_m, dp.source,
			(SELECT count(*) FROM orders x WHERE x.assigned_driver_id = d.id AND x.status IN ('assigned', 'en_route', 'arrived')),
			(SELECT count(*) FROM orders x WHERE x.assigned_driver_id = d.id AND x.status = 'delivered' AND x.delivered_at >= $2),
			(SELECT count(*) FROM orders x WHERE x.assigned_driver_id = d.id AND x.status = 'failed' AND x.failed_at >= $2)
		FROM drivers d
		LEFT JOIN vehicles v ON v.id = d.vehicle_id
		LEFT JOIN driver_positions dp ON dp.driver_id = d.id
		WHERE d.workspace_id = $1`
	args := []any{ws.ID, day.UTC()}
	if onlyID != "" {
		sql += ` AND d.id = $3`
		args = append(args, onlyID)
	}
	sql += ` ORDER BY d.display_name`
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	var out []Driver
	for rows.Next() {
		var d Driver
		var vl, vk *string
		var vc *int
		var pAt *time.Time
		var pLat, pLng *float64
		var pAcc *float32
		var pSrc *string
		if err := rows.Scan(&d.ID, &d.DisplayName, &d.ContactPlaceholder, &d.Availability, &d.HasLogin, &vl, &vk, &vc,
			&pAt, &pLat, &pLng, &pAcc, &pSrc, &d.Workload.Active, &d.Workload.DeliveredToday, &d.Workload.FailedToday); err != nil {
			rows.Close()
			return nil, err
		}
		if vl != nil {
			d.Vehicle = &Vehicle{Label: *vl, Kind: *vk, CapacityUnits: *vc}
		}
		if pAt != nil {
			age := now.Sub(*pAt)
			if age < 0 {
				age = 0
			}
			d.Position = &Position{DriverID: d.ID, Lat: *pLat, Lng: *pLng, RecordedAt: *pAt, AccuracyM: pAcc, Source: *pSrc,
				AgeS:      int(age.Seconds()),
				Freshness: string(domain.ClassifyFreshness(age, time.Duration(ws.Settings.LiveWithinS)*time.Second, time.Duration(ws.Settings.StaleAfterS)*time.Second))}
		}
		out = append(out, d)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	ids := make([]string, len(out))
	for i := range out {
		sh, err := currentShift(ctx, q, ws.ID, out[i].ID, now)
		if err != nil {
			return nil, err
		}
		out[i].Shift = sh
		ids[i] = out[i].ID
	}
	if online, err := s.Presence.Online(ctx, ws.ID, ids); err == nil {
		for i := range out {
			out[i].AppOnline = online[out[i].ID]
		}
	}
	if out == nil {
		out = []Driver{} // encode as [] rather than null
	}
	return out, nil
}

func (s *Service) ListDrivers(ctx context.Context, p Principal) ([]Driver, error) {
	if !p.CanRead() {
		return nil, apperr.Forbidden("Not allowed.")
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return nil, err
	}
	return s.listDrivers(ctx, s.DB, ws, "")
}

type DriverDetail struct {
	Driver  Driver     `json:"driver"`
	Orders  []Order    `json:"orders"`
	Route   *RoutePlan `json:"route"`
	Shifts  []Shift    `json:"shifts"`
	SyncLog []SyncLog  `json:"sync_log"`
}

type SyncLog struct {
	DeviceID   string    `json:"device_id"`
	Received   int       `json:"received"`
	Applied    int       `json:"applied"`
	Duplicates int       `json:"duplicates"`
	Conflicts  int       `json:"conflicts"`
	Rejected   int       `json:"rejected"`
	CreatedAt  time.Time `json:"created_at"`
}

func (s *Service) DriverDetail(ctx context.Context, p Principal, id string) (DriverDetail, error) {
	var out DriverDetail
	if !p.CanRead() {
		return out, apperr.Forbidden("Not allowed.")
	}
	if _, err := uuid.Parse(id); err != nil {
		return out, apperr.NotFound("driver")
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return out, err
	}
	ds, err := s.listDrivers(ctx, s.DB, ws, id)
	if err != nil {
		return out, err
	}
	if len(ds) == 0 {
		return out, apperr.NotFound("driver")
	}
	out.Driver = ds[0]
	day := startOfDay(s.Now(), ws.Location)
	rows, err := s.DB.Query(ctx, `SELECT `+orderColumns+orderFrom+` WHERE o.workspace_id = $1 AND o.assigned_driver_id = $2
		AND (o.status IN ('assigned', 'en_route', 'arrived') OR o.updated_at >= $3) ORDER BY o.window_start`, p.WorkspaceID, id, day.UTC())
	if err != nil {
		return out, err
	}
	out.Orders, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Order, error) { return scanOrder(r) })
	if err != nil {
		return out, err
	}
	out.Route, err = s.activePlan(ctx, s.DB, ws, id)
	if err != nil {
		return out, err
	}
	rows, err = s.DB.Query(ctx, `SELECT `+shiftColumns+` FROM shifts s WHERE s.workspace_id = $1 AND s.driver_id = $2 ORDER BY s.starts_at DESC LIMIT 10`, p.WorkspaceID, id)
	if err != nil {
		return out, err
	}
	out.Shifts, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Shift, error) { return scanShift(r) })
	if err != nil {
		return out, err
	}
	rows, err = s.DB.Query(ctx, `SELECT device_id, received, applied, duplicates, conflicts, rejected, created_at FROM sync_attempts
		WHERE workspace_id = $1 AND driver_id = $2 ORDER BY created_at DESC LIMIT 20`, p.WorkspaceID, id)
	if err != nil {
		return out, err
	}
	out.SyncLog, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (SyncLog, error) {
		var l SyncLog
		err := r.Scan(&l.DeviceID, &l.Received, &l.Applied, &l.Duplicates, &l.Conflicts, &l.Rejected, &l.CreatedAt)
		return l, err
	})
	return out, err
}

func (s *Service) SetAvailability(ctx context.Context, p Principal, id, availability string) (Driver, error) {
	if !p.IsDispatcher() {
		return Driver{}, apperr.Forbidden("Only dispatchers can change availability.")
	}
	if availability != "available" && availability != "on_break" && availability != "off_duty" {
		return Driver{}, apperr.Validation("Choose available, on_break or off_duty.", map[string]string{"availability": availability})
	}
	if _, err := uuid.Parse(id); err != nil {
		return Driver{}, apperr.NotFound("driver")
	}
	ws, err := s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return Driver{}, err
	}
	var out Driver
	err = s.tx(ctx, func(tx pgx.Tx) error {
		var before string
		if err := tx.QueryRow(ctx, `SELECT availability FROM drivers WHERE workspace_id = $1 AND id = $2 FOR UPDATE`, p.WorkspaceID, id).Scan(&before); err != nil {
			return notFound(err, "driver")
		}
		if _, err := tx.Exec(ctx, `UPDATE drivers SET availability = $3 WHERE workspace_id = $1 AND id = $2`, p.WorkspaceID, id, availability); err != nil {
			return err
		}
		ds, err := s.listDrivers(ctx, tx, ws, id)
		if err != nil {
			return err
		}
		out = ds[0]
		if err := audit(ctx, tx, p, "driver.availability", "driver", id, fmt.Sprintf("%s: %s → %s", out.DisplayName, before, availability),
			map[string]string{"availability": before}, map[string]string{"availability": availability}); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "driver.updated", out, emitOpts{Drivers: []string{id}})
	})
	return out, err
}

// ---- board snapshot ----

type Zone struct {
	ID       string          `json:"id"`
	Code     string          `json:"code"`
	Name     string          `json:"name"`
	Boundary json.RawMessage `json:"boundary"` // GeoJSON polygon
}

type Board struct {
	Workspace  Workspace  `json:"workspace"`
	ServerTime time.Time  `json:"server_time"`
	HeadSeq    int64      `json:"head_seq"`
	Orders     []Order    `json:"orders"`
	Drivers    []Driver   `json:"drivers"`
	Zones      []Zone     `json:"zones"`
	Conflicts  []Conflict `json:"conflicts"`
	Sim        SimStatus  `json:"simulator"`
}

// Board returns everything the Live Board needs, read in one REPEATABLE READ transaction so the
// snapshot and its head sequence are consistent: the client resumes the stream from HeadSeq.
func (s *Service) Board(ctx context.Context, p Principal) (Board, error) {
	var b Board
	if !p.CanRead() {
		return b, apperr.Forbidden("Not allowed.")
	}
	err := pgx.BeginTxFunc(ctx, s.DB, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var err error
		b.Workspace, err = s.Workspace(ctx, tx, p.WorkspaceID)
		if err != nil {
			return err
		}
		b.ServerTime = s.Now()
		b.HeadSeq, err = HeadSeq(ctx, tx, p.WorkspaceID)
		if err != nil {
			return err
		}
		day := startOfDay(b.ServerTime, b.Workspace.Location)
		rows, err := tx.Query(ctx, `SELECT `+orderColumns+orderFrom+` WHERE o.workspace_id = $1 AND
			(o.status IN ('pending', 'assigned', 'en_route', 'arrived') OR o.updated_at >= $2 OR (o.window_start >= $2 AND o.window_start < $3))
			ORDER BY o.window_start, o.reference`, p.WorkspaceID, day.UTC(), day.AddDate(0, 0, 1).UTC())
		if err != nil {
			return err
		}
		b.Orders, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Order, error) { return scanOrder(r) })
		if err != nil {
			return err
		}
		b.Drivers, err = s.listDrivers(ctx, tx, b.Workspace, "")
		if err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `SELECT id, code, name, ST_AsGeoJSON(boundary::geometry, 6) FROM zones WHERE workspace_id = $1 ORDER BY code`, p.WorkspaceID)
		if err != nil {
			return err
		}
		b.Zones, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Zone, error) {
			var z Zone
			var g string
			err := r.Scan(&z.ID, &z.Code, &z.Name, &g)
			z.Boundary = json.RawMessage(g)
			return z, err
		})
		if err != nil {
			return err
		}
		b.Conflicts, err = s.listConflicts(ctx, tx, p.WorkspaceID, "AND c.resolved_at IS NULL")
		return err
	})
	b.Sim = s.sims.Status(p.WorkspaceID)
	if b.Orders == nil {
		b.Orders = []Order{}
	}
	return b, err
}
