// Package seed creates the synthetic demo workspaces. Everything here is fictional: people,
// vehicles and stop labels are invented, and stop coordinates are suburb-level points in inner
// Melbourne with no street addresses. Times are relative to the moment the seed runs so the
// demo works whenever it is started.
package seed

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Omar-Azhari/dispatch/api/internal/auth"
)

// DemoPassword is shared by every seeded account. It is documented in the README and only
// exists when DEMO_MODE seeds the database.
const DemoPassword = "dispatch-demo-2026"

var ns = uuid.MustParse("6f1c2a52-7d0e-4c55-9a8e-5e2b8f0d1c11")

// ID returns the deterministic id for a named seed entity, so ids survive a demo reset.
func ID(name string) string { return uuid.NewSHA1(ns, []byte(name)).String() }

var (
	WorkspaceNorthside = ID("workspace:northside")
	WorkspaceBayside   = ID("workspace:bayside")
	DriverAmira        = ID("driver:amira")
	DriverBen          = ID("driver:ben")
	DriverChloe        = ID("driver:chloe")
	DriverLena         = ID("driver:lena")
)

type user struct {
	key, email, name, ws, role string
}

var users = []user{
	{"priya", "dispatcher@northside.example", "Priya Raman", WorkspaceNorthside, "dispatcher"},
	{"sam", "viewer@northside.example", "Sam Whitlock", WorkspaceNorthside, "viewer"},
	{"amira", "amira@northside.example", "Amira Haddad", WorkspaceNorthside, "driver"},
	{"ben", "ben@northside.example", "Ben Okafor", WorkspaceNorthside, "driver"},
	{"chloe", "chloe@northside.example", "Chloe Nguyen", WorkspaceNorthside, "driver"},
	{"marco", "dispatcher@bayside.example", "Marco Bellini", WorkspaceBayside, "dispatcher"},
	{"lena", "lena@bayside.example", "Lena Fischer", WorkspaceBayside, "driver"},
}

type place struct {
	label    string
	lat, lng float64
}

// Suburb-level synthetic stop points.
var (
	depot        = place{"North Depot (synthetic)", -37.7670, 144.9600}
	carltonNorth = place{"Carlton North, synthetic stop CN-04", -37.7840, 144.9720}
	coburg       = place{"Coburg, synthetic stop CB-11", -37.7440, 144.9640}
	fitzroyNorth = place{"Fitzroy North, synthetic stop FN-07", -37.7830, 144.9850}
	brunswickE   = place{"Brunswick East, synthetic stop BE-02", -37.7700, 144.9780}
	northcote    = place{"Northcote, synthetic stop NC-15", -37.7700, 144.9990}
	thornbury    = place{"Thornbury, synthetic stop TB-03", -37.7550, 145.0050}
	cliftonHill  = place{"Clifton Hill, synthetic stop CH-09", -37.7890, 144.9950}
	kew          = place{"Kew, synthetic stop KW-01", -37.8060, 145.0300}
	bayDepot     = place{"Bay Depot (synthetic)", -37.8640, 144.9810}
	elwood       = place{"Elwood, synthetic stop EW-05", -37.8820, 144.9850}
	stkilda      = place{"St Kilda, synthetic stop SK-02", -37.8670, 144.9800}
)

type zone struct {
	code, name string
	lat, lng   float64
}

var zones = []zone{
	{"N1", "Brunswick (synthetic zone)", -37.7670, 144.9600},
	{"N2", "Brunswick East (synthetic zone)", -37.7700, 144.9800},
	{"N3", "Carlton North (synthetic zone)", -37.7850, 144.9700},
	{"N4", "Fitzroy North (synthetic zone)", -37.7830, 144.9880},
	{"N5", "Northcote (synthetic zone)", -37.7700, 145.0030},
	{"N6", "Coburg (synthetic zone)", -37.7450, 144.9640},
	{"N7", "Thornbury (synthetic zone)", -37.7520, 145.0060},
	{"N8", "Clifton Hill (synthetic zone)", -37.7900, 145.0020},
}

// Run resets and seeds all demo data. It keeps workspaces, users, memberships and sessions
// (upserted by fixed ids) so signed-in demo users stay signed in across a reset.
func Run(ctx context.Context, pool *pgxpool.Pool, now time.Time, storageDir string) error {
	hash, err := auth.HashPassword(DemoPassword)
	if err != nil {
		return err
	}
	loc, err := time.LoadLocation("Australia/Melbourne")
	if err != nil {
		return err
	}
	now = now.UTC().Truncate(time.Second)
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		settingsNS, _ := json.Marshal(map[string]any{"speed_kmh": 25, "detour_factor": 1.3, "live_within_s": 30, "stale_after_s": 120, "basemap": "openfreemap", "reference_prefix": "NS"})
		settingsBF, _ := json.Marshal(map[string]any{"speed_kmh": 25, "detour_factor": 1.3, "live_within_s": 30, "stale_after_s": 120, "basemap": "openfreemap", "reference_prefix": "BF"})
		for _, w := range []struct {
			id, slug, name string
			settings       []byte
		}{{WorkspaceNorthside, "northside-demo", "Northside Couriers (demo)", settingsNS}, {WorkspaceBayside, "bayside-demo", "Bayside Freight (demo)", settingsBF}} {
			if _, err := tx.Exec(ctx, `INSERT INTO workspaces (id, slug, name, timezone, settings, is_demo) VALUES ($1, $2, $3, 'Australia/Melbourne', $4, true)
				ON CONFLICT (id) DO UPDATE SET slug = EXCLUDED.slug, name = EXCLUDED.name, settings = EXCLUDED.settings`, w.id, w.slug, w.name, w.settings); err != nil {
				return err
			}
		}
		for _, u := range users {
			if _, err := tx.Exec(ctx, `INSERT INTO users (id, email, display_name, password_hash) VALUES ($1, $2, $3, $4)
				ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, display_name = EXCLUDED.display_name, password_hash = EXCLUDED.password_hash, disabled_at = NULL`,
				ID("user:"+u.key), u.email, u.name, hash); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1, $2, $3)
				ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role`, u.ws, ID("user:"+u.key), u.role); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `TRUNCATE orders, assignments, delivery_events, sync_results, sync_conflicts, sync_attempts,
			driver_location_events, driver_positions, route_plans, proof_attachments, notifications, audit_log, shifts, zones, drivers, vehicles CASCADE`); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM workspace_events`); err != nil {
			return err
		}

		for _, z := range zones {
			poly := fmt.Sprintf("SRID=4326;POLYGON((%[2]f %[1]f, %[4]f %[1]f, %[4]f %[3]f, %[2]f %[3]f, %[2]f %[1]f))",
				z.lat-0.0085, z.lng-0.0105, z.lat+0.0085, z.lng+0.0105)
			if _, err := tx.Exec(ctx, `INSERT INTO zones (id, workspace_id, code, name, boundary) VALUES ($1, $2, $3, $4, $5::geography)`,
				ID("zone:"+z.code), WorkspaceNorthside, z.code, z.name, poly); err != nil {
				return err
			}
		}

		type veh struct {
			key, ws, label, kind string
			cap                  int
		}
		for _, v := range []veh{
			{"van03", WorkspaceNorthside, "Van 03", "van", 40},
			{"bike07", WorkspaceNorthside, "Cargo bike 07", "cargo_bike", 8},
			{"car12", WorkspaceNorthside, "Car 12", "car", 15},
			{"van21", WorkspaceBayside, "Van 21", "van", 40},
		} {
			if _, err := tx.Exec(ctx, `INSERT INTO vehicles (id, workspace_id, label, kind, capacity_units) VALUES ($1, $2, $3, $4, $5)`,
				ID("vehicle:"+v.key), v.ws, v.label, v.kind, v.cap); err != nil {
				return err
			}
		}
		type drv struct{ id, ws, user, name, contact, vehicle string }
		for _, d := range []drv{
			{DriverAmira, WorkspaceNorthside, "amira", "Amira Haddad", "Contact via dispatch radio (placeholder)", "van03"},
			{DriverBen, WorkspaceNorthside, "ben", "Ben Okafor", "Contact via dispatch radio (placeholder)", "bike07"},
			{DriverChloe, WorkspaceNorthside, "chloe", "Chloe Nguyen", "Contact via dispatch radio (placeholder)", "car12"},
			{DriverLena, WorkspaceBayside, "lena", "Lena Fischer", "Contact via dispatch radio (placeholder)", "van21"},
		} {
			if _, err := tx.Exec(ctx, `INSERT INTO drivers (id, workspace_id, user_id, display_name, contact_placeholder, vehicle_id) VALUES ($1, $2, $3, $4, $5, $6)`,
				d.id, d.ws, ID("user:"+d.user), d.name, d.contact, ID("vehicle:"+d.vehicle)); err != nil {
				return err
			}
		}

		pt := func(p place) string { return fmt.Sprintf("SRID=4326;POINT(%f %f)", p.lng, p.lat) }
		type shift struct {
			key, ws, driver string
			start, end      time.Duration
			active          bool
			at              place
		}
		for _, s := range []shift{
			{"amira:today", WorkspaceNorthside, DriverAmira, -2 * time.Hour, 7 * time.Hour, true, depot},
			{"ben:today", WorkspaceNorthside, DriverBen, -90 * time.Minute, 6 * time.Hour, true, carltonNorth},
			{"chloe:today", WorkspaceNorthside, DriverChloe, -15 * time.Minute, 8 * time.Hour, false, place{"Northcote base (synthetic)", -37.7700, 144.9990}},
			{"lena:today", WorkspaceBayside, DriverLena, -time.Hour, 7 * time.Hour, true, bayDepot},
		} {
			startsAt := now.Add(s.start)
			if s.active {
				if _, err := tx.Exec(ctx, `INSERT INTO shifts (id, workspace_id, driver_id, starts_at, ends_at, status, start_label, start_point, location_mode, location_consent_at, started_at)
					VALUES ($1, $2, $3, $4, $5, 'active', $6, $7::geography, 'simulated', $4, $4)`,
					ID("shift:"+s.key), s.ws, s.driver, startsAt, now.Add(s.end), s.at.label, pt(s.at)); err != nil {
					return err
				}
			} else {
				if _, err := tx.Exec(ctx, `INSERT INTO shifts (id, workspace_id, driver_id, starts_at, ends_at, status, start_label, start_point)
					VALUES ($1, $2, $3, $4, $5, 'scheduled', $6, $7::geography)`,
					ID("shift:"+s.key), s.ws, s.driver, startsAt, now.Add(s.end), s.at.label, pt(s.at)); err != nil {
					return err
				}
			}
		}
		// Recent simulated positions for drivers already on shift.
		for _, p := range []struct {
			driver, ws, shift string
			at                place
			age               time.Duration
		}{
			{DriverAmira, WorkspaceNorthside, "amira:today", depot, 20 * time.Second},
			{DriverBen, WorkspaceNorthside, "ben:today", place{"", -37.7845, 144.9760}, 40 * time.Second},
			{DriverLena, WorkspaceBayside, "lena:today", bayDepot, 30 * time.Second},
		} {
			ev := ID(fmt.Sprintf("loc:%s:%d", p.driver, now.Unix()))
			if _, err := tx.Exec(ctx, `INSERT INTO driver_location_events (workspace_id, driver_id, shift_id, event_id, recorded_at, point, accuracy_m, source)
				VALUES ($1, $2, $3, $4, $5, $6::geography, 10, 'simulated')`, p.ws, p.driver, ID("shift:"+p.shift), ev, now.Add(-p.age), pt(p.at)); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO driver_positions (driver_id, workspace_id, shift_id, event_id, point, recorded_at, accuracy_m, source)
				VALUES ($1, $2, $3, $4, $5::geography, $6, 10, 'simulated')`, p.driver, p.ws, ID("shift:"+p.shift), ev, pt(p.at), now.Add(-p.age)); err != nil {
				return err
			}
		}

		type ord struct {
			ref, ws        string
			at             place
			ws0, ws1       time.Duration
			priority       string
			status, driver string
			notes          string
			service        int
		}
		today := []ord{
			{"NS-1001", WorkspaceNorthside, carltonNorth, 20 * time.Minute, 2 * time.Hour, "standard", "assigned", DriverAmira, "Leave with building concierge (synthetic instruction).", 5},
			{"NS-1002", WorkspaceNorthside, coburg, 30 * time.Minute, 3 * time.Hour, "priority", "assigned", DriverAmira, "Side gate; ring bell twice (synthetic instruction).", 5},
			{"NS-1003", WorkspaceNorthside, fitzroyNorth, -10 * time.Minute, 90 * time.Minute, "urgent", "en_route", DriverBen, "Temperature-sensitive parcel (synthetic).", 4},
			{"NS-1004", WorkspaceNorthside, brunswickE, time.Hour, 4 * time.Hour, "standard", "pending", "", "", 5},
			{"NS-1005", WorkspaceNorthside, northcote, 45 * time.Minute, 165 * time.Minute, "priority", "pending", "", "Call recipient placeholder on arrival.", 6},
			{"NS-1006", WorkspaceNorthside, thornbury, time.Hour, 3 * time.Hour, "standard", "assigned", DriverBen, "", 5},
			{"NS-1007", WorkspaceNorthside, cliftonHill, -3 * time.Hour, -time.Hour, "standard", "delivered", DriverBen, "", 5},
			{"NS-1008", WorkspaceNorthside, kew, -10 * time.Minute, 12 * time.Minute, "urgent", "assigned", DriverAmira, "Demo: this window is deliberately too tight to reach from the depot, so route planning reports it as unreachable.", 5},
			{"BF-2001", WorkspaceBayside, elwood, 30 * time.Minute, 3 * time.Hour, "standard", "pending", "", "", 5},
			{"BF-2002", WorkspaceBayside, stkilda, 20 * time.Minute, 2 * time.Hour, "priority", "assigned", DriverLena, "", 5},
		}
		for i, o := range today {
			id := ID("order:" + o.ref)
			var driver any
			if o.driver != "" {
				driver = o.driver
			}
			created := now.Add(-3*time.Hour - time.Duration(len(today)-i)*time.Minute)
			if _, err := tx.Exec(ctx, `INSERT INTO orders (id, workspace_id, reference, status, priority, dropoff_label, dropoff_point, zone_id, window_start, window_end,
					service_minutes, notes, recipient_placeholder, assigned_driver_id, version, delivered_at, arrived_at, created_by, created_at, updated_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7::geography,
					(SELECT z.id FROM zones z WHERE z.workspace_id = $2 AND ST_Covers(z.boundary, $7::geography) ORDER BY z.code LIMIT 1),
					$8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18)`,
				id, o.ws, o.ref, o.status, o.priority, o.at.label, pt(o.at), now.Add(o.ws0), now.Add(o.ws1), o.service, o.notes,
				"Recipient (placeholder)", driver, versionFor(o.status), deliveredAt(o.status, now, o.ws1), deliveredAt(o.status, now, o.ws1),
				dispatcherFor(o.ws), created); err != nil {
				return fmt.Errorf("seed order %s: %w", o.ref, err)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, actor_user_id, actor_role, kind, to_status, occurred_at, recorded_at, source, order_version)
				VALUES ($1, $2, $3, 'dispatcher', 'created', 'pending', $4, $4, 'system', 1)`, o.ws, id, dispatcherFor(o.ws), created); err != nil {
				return err
			}
			if o.driver != "" {
				assignedAt := created.Add(5 * time.Minute)
				var ended any
				var endReason any
				if o.status == "delivered" {
					ended, endReason = deliveredAt(o.status, now, o.ws1), "delivered"
				}
				if _, err := tx.Exec(ctx, `INSERT INTO assignments (workspace_id, order_id, driver_id, assigned_by, assigned_at, order_version, ended_at, end_reason)
					VALUES ($1, $2, $3, $4, $5, 2, $6, $7)`, o.ws, id, o.driver, dispatcherFor(o.ws), assignedAt, ended, endReason); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, actor_user_id, actor_role, driver_id, kind, from_status, to_status, occurred_at, recorded_at, source, order_version)
					VALUES ($1, $2, $3, 'dispatcher', $4, 'assigned', 'pending', 'assigned', $5, $5, 'system', 2)`, o.ws, id, dispatcherFor(o.ws), o.driver, assignedAt); err != nil {
					return err
				}
				steps := map[string][]string{"en_route": {"en_route"}, "delivered": {"en_route", "arrived", "delivered"}}[o.status]
				prev := "assigned"
				t := assignedAt
				for j, st := range steps {
					t = t.Add(10 * time.Minute)
					if st == "delivered" {
						t = deliveredAt(o.status, now, o.ws1).(time.Time)
					}
					if _, err := tx.Exec(ctx, `INSERT INTO delivery_events (workspace_id, order_id, client_event_id, actor_user_id, actor_role, driver_id, kind, from_status, to_status, occurred_at, recorded_at, source, order_version)
						VALUES ($1, $2, $3, $4, 'driver', $5, 'transition', $6, $7, $8, $8, 'system', $9)`,
						o.ws, id, "seed-"+o.ref+"-"+st, userForDriver(o.driver), o.driver, prev, st, t, 3+j); err != nil {
						return err
					}
					prev = st
				}
			}
		}

		// Six previous days of synthetic history so reports have something to show.
		rng := rand.New(rand.NewSource(42))
		todayLocal := now.In(loc)
		n := 1200
		reasons := []string{"recipient_unavailable", "access_issue", "address_issue", "refused"}
		stops := []place{carltonNorth, coburg, fitzroyNorth, brunswickE, northcote, thornbury, cliftonHill}
		for day := 6; day >= 1; day-- {
			d := time.Date(todayLocal.Year(), todayLocal.Month(), todayLocal.Day()-day, 0, 0, 0, 0, loc)
			for _, drv := range []string{DriverAmira, DriverBen, DriverChloe} {
				shStart := d.Add(8 * time.Hour)
				shEnd := d.Add(16 * time.Hour)
				if _, err := tx.Exec(ctx, `INSERT INTO shifts (id, workspace_id, driver_id, starts_at, ends_at, status, start_label, start_point, location_mode, location_consent_at, started_at, ended_at)
					VALUES ($1, $2, $3, $4, $5, 'ended', $6, $7::geography, 'simulated', $4, $4, $5)`,
					ID(fmt.Sprintf("shift:%s:%d", drv, day)), WorkspaceNorthside, drv, shStart.UTC(), shEnd.UTC(), depot.label, pt(depot)); err != nil {
					return err
				}
				count := 4 + rng.Intn(4)
				for k := 0; k < count; k++ {
					n++
					ref := fmt.Sprintf("HX-%d", n)
					at := stops[rng.Intn(len(stops))]
					wStart := shStart.Add(time.Duration(rng.Intn(5)) * time.Hour)
					wEnd := wStart.Add(time.Duration(2+rng.Intn(2)) * time.Hour)
					roll := rng.Float64()
					status := "delivered"
					var deliveredT, failedT, cancelledT any
					var reason any
					switch {
					case roll < 0.08:
						status = "failed"
						failedT = wStart.Add(time.Duration(30+rng.Intn(60)) * time.Minute).UTC()
						reason = reasons[rng.Intn(len(reasons))]
					case roll < 0.12:
						status = "cancelled"
						cancelledT = wStart.Add(-time.Duration(30+rng.Intn(60)) * time.Minute).UTC()
					default:
						offset := time.Duration(rng.Intn(int(wEnd.Sub(wStart).Minutes()))) * time.Minute
						if rng.Float64() < 0.12 {
							offset = wEnd.Sub(wStart) + time.Duration(5+rng.Intn(40))*time.Minute // late
						}
						deliveredT = wStart.Add(offset).UTC()
					}
					var cancelReason any
					if status == "cancelled" {
						cancelReason = "customer_request"
					}
					if _, err := tx.Exec(ctx, `INSERT INTO orders (id, workspace_id, reference, status, priority, dropoff_label, dropoff_point, window_start, window_end,
							notes, assigned_driver_id, version, delivered_at, failed_at, failure_reason, cancelled_at, cancel_reason, created_by, created_at, updated_at)
						VALUES ($1, $2, $3, $4, 'standard', $5, $6::geography, $7, $8, 'Seeded synthetic history.', $9, 5,
							$10::timestamptz, $11::timestamptz, $12::text, $13::timestamptz, $14::text, $15, $16, $17)`,
						ID("order:"+ref), WorkspaceNorthside, ref, status, at.label, pt(at), wStart.UTC(), wEnd.UTC(), drv,
						deliveredT, failedT, reason, cancelledT, cancelReason, dispatcherFor(WorkspaceNorthside), wStart.Add(-3*time.Hour).UTC(), firstTime(deliveredT, failedT, cancelledT)); err != nil {
						return fmt.Errorf("seed history %s: %w", ref, err)
					}
				}
			}
		}

		for _, w := range []string{WorkspaceNorthside, WorkspaceBayside} {
			if _, err := tx.Exec(ctx, `INSERT INTO audit_log (workspace_id, action, entity_type, entity_id, summary) VALUES ($1, 'demo.seeded', 'workspace', $1, 'Demo data seeded (synthetic)')`, w); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 7101))`, w); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO workspace_events (workspace_id, type, payload) VALUES ($1, 'workspace.reset', '{"reason":"demo seed"}')`, w); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if storageDir != "" {
		for _, w := range []string{WorkspaceNorthside, WorkspaceBayside} {
			_ = os.RemoveAll(filepath.Join(storageDir, "proofs", w))
		}
	}
	return nil
}

func versionFor(status string) int {
	switch status {
	case "pending":
		return 1
	case "assigned":
		return 2
	case "en_route":
		return 3
	default:
		return 5
	}
}

func deliveredAt(status string, now time.Time, windowEnd time.Duration) any {
	if status != "delivered" {
		return nil
	}
	return now.Add(windowEnd - 30*time.Minute)
}

func dispatcherFor(ws string) string {
	if ws == WorkspaceBayside {
		return ID("user:marco")
	}
	return ID("user:priya")
}

func userForDriver(driver string) string {
	switch driver {
	case DriverAmira:
		return ID("user:amira")
	case DriverBen:
		return ID("user:ben")
	case DriverChloe:
		return ID("user:chloe")
	default:
		return ID("user:lena")
	}
}

// firstTime returns the first non-nil time among the arguments (used for updated_at).
func firstTime(vals ...any) time.Time {
	for _, v := range vals {
		if t, ok := v.(time.Time); ok {
			return t
		}
	}
	return time.Now().UTC()
}
