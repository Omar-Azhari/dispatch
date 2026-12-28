package app

import (
	"context"
	"fmt"
	"math"
	"math/rand"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/geo"
)

// The simulator moves drivers whose active shift is in "simulated" location mode in straight
// lines towards their next stop and submits each fix through the same ingestion path a real
// device uses (same validation, dedupe and projection rules). It never marks deliveries; drivers
// still act in the driver client. Runs are bounded: at most 30 minutes, at most 50 drivers,
// ticks no faster than once per second.

type SimConfig struct {
	SpeedMultiplier float64 `json:"speed_multiplier"`
	IntervalMs      int     `json:"interval_ms"`
	Chaos           bool    `json:"chaos"`
	DurationMin     int     `json:"duration_min"`
}

type SimDriverState struct {
	DriverID   string    `json:"driver_id"`
	Name       string    `json:"name"`
	TargetRef  string    `json:"target_reference,omitempty"`
	DistanceM  float64   `json:"distance_to_target_m"`
	State      string    `json:"state"` // moving | at_stop | idle
	LastSentAt time.Time `json:"last_sent_at"`
}

type SimStatus struct {
	Running    bool             `json:"running"`
	StartedAt  *time.Time       `json:"started_at"`
	StopsAt    *time.Time       `json:"stops_at"`
	Config     SimConfig        `json:"config"`
	Sent       int64            `json:"sent"`
	Accepted   int64            `json:"accepted"`
	Duplicates int64            `json:"duplicates_sent"`
	OutOfOrder int64            `json:"out_of_order_sent"`
	Ignored    int64            `json:"ignored_by_projection"`
	Errors     int64            `json:"errors"`
	LastError  string           `json:"last_error,omitempty"`
	Drivers    []SimDriverState `json:"drivers"`
	Label      string           `json:"label"`
}

type simRun struct {
	cancel context.CancelFunc
	mu     sync.Mutex
	status SimStatus
	last   map[string]LocationEvent
	pos    map[string]geo.Point
}

type SimRegistry struct {
	mu   sync.Mutex
	runs map[string]*simRun
}

func NewSimRegistry() *SimRegistry { return &SimRegistry{runs: map[string]*simRun{}} }

const simLabel = "Simulated positions: synthetic straight-line movement, not real GPS."

func (r *SimRegistry) Status(ws string) SimStatus {
	r.mu.Lock()
	run := r.runs[ws]
	r.mu.Unlock()
	if run == nil {
		return SimStatus{Label: simLabel, Drivers: []SimDriverState{}}
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	st := run.status
	st.Drivers = append([]SimDriverState(nil), st.Drivers...)
	return st
}

func (r *SimRegistry) ForgetDriver(ws, driverID string) {
	r.mu.Lock()
	run := r.runs[ws]
	r.mu.Unlock()
	if run != nil {
		run.mu.Lock()
		delete(run.pos, driverID)
		delete(run.last, driverID)
		run.mu.Unlock()
	}
}

func (r *SimRegistry) stop(ws string) {
	r.mu.Lock()
	run := r.runs[ws]
	r.mu.Unlock()
	if run != nil {
		run.cancel()
	}
}

func (r *SimRegistry) StopAll() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, run := range r.runs {
		run.cancel()
	}
}

func (s *Service) SimStatus(p Principal) (SimStatus, error) {
	if !p.CanRead() {
		return SimStatus{}, apperr.Forbidden("Not allowed.")
	}
	return s.sims.Status(p.WorkspaceID), nil
}

func (s *Service) StopSim(ctx context.Context, p Principal) (SimStatus, error) {
	if !p.IsDispatcher() {
		return SimStatus{}, apperr.Forbidden("Only dispatchers control the simulator.")
	}
	s.sims.stop(p.WorkspaceID)
	_ = s.tx(ctx, func(tx pgxTx) error {
		return audit(ctx, tx, p, "simulator.stopped", "workspace", p.WorkspaceID, "Stopped the location simulator", nil, nil)
	})
	time.Sleep(50 * time.Millisecond)
	return s.sims.Status(p.WorkspaceID), nil
}

func (s *Service) StartSim(ctx context.Context, p Principal, cfg SimConfig) (SimStatus, error) {
	if !p.IsDispatcher() {
		return SimStatus{}, apperr.Forbidden("Only dispatchers control the simulator.")
	}
	if !s.Cfg.DemoMode {
		return SimStatus{}, apperr.Forbidden("The simulator is only available in demo mode.")
	}
	if cfg.SpeedMultiplier == 0 {
		cfg.SpeedMultiplier = 4
	}
	if cfg.IntervalMs == 0 {
		cfg.IntervalMs = 2000
	}
	if cfg.DurationMin == 0 {
		cfg.DurationMin = 30
	}
	errs := map[string]string{}
	if cfg.SpeedMultiplier < 1 || cfg.SpeedMultiplier > 20 {
		errs["speed_multiplier"] = "1–20"
	}
	if cfg.IntervalMs < 1000 || cfg.IntervalMs > 10000 {
		errs["interval_ms"] = "1000–10000"
	}
	if cfg.DurationMin < 1 || cfg.DurationMin > 30 {
		errs["duration_min"] = "1–30"
	}
	if len(errs) > 0 {
		return SimStatus{}, apperr.Validation("Simulator settings out of range.", errs)
	}
	s.sims.stop(p.WorkspaceID)
	runCtx, cancel := context.WithTimeout(context.Background(), time.Duration(cfg.DurationMin)*time.Minute)
	now := s.Now()
	stops := now.Add(time.Duration(cfg.DurationMin) * time.Minute)
	run := &simRun{cancel: cancel, last: map[string]LocationEvent{}, pos: map[string]geo.Point{},
		status: SimStatus{Running: true, StartedAt: &now, StopsAt: &stops, Config: cfg, Label: simLabel, Drivers: []SimDriverState{}}}
	s.sims.mu.Lock()
	s.sims.runs[p.WorkspaceID] = run
	s.sims.mu.Unlock()
	_ = s.tx(ctx, func(tx pgxTx) error {
		return audit(ctx, tx, p, "simulator.started", "workspace", p.WorkspaceID,
			fmt.Sprintf("Started the location simulator (×%.0f speed, %d ms ticks, chaos %v, %d min)", cfg.SpeedMultiplier, cfg.IntervalMs, cfg.Chaos, cfg.DurationMin), nil, cfg)
	})
	go s.runSim(runCtx, p.WorkspaceID, run)
	return s.sims.Status(p.WorkspaceID), nil
}

type simDriver struct {
	driverID, userID, name string
	start                  geo.Point
	current                *geo.Point
	targetRef              *string
	target                 *geo.Point
}

func (s *Service) runSim(ctx context.Context, ws string, run *simRun) {
	defer func() {
		run.mu.Lock()
		run.status.Running = false
		run.mu.Unlock()
	}()
	rng := rand.New(rand.NewSource(20271225))
	interval := time.Duration(run.status.Config.IntervalMs) * time.Millisecond
	t := time.NewTicker(interval)
	defer t.Stop()
	tick := 0
	for {
		s.simTick(ctx, ws, run, rng, interval, tick)
		tick++
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (s *Service) simTick(ctx context.Context, ws string, run *simRun, rng *rand.Rand, interval time.Duration, tick int) {
	rows, err := s.DB.Query(ctx, `SELECT d.id, d.user_id, d.display_name,
			ST_Y(sh.start_point::geometry), ST_X(sh.start_point::geometry),
			ST_Y(dp.point::geometry), ST_X(dp.point::geometry),
			t.reference, ST_Y(t.dropoff_point::geometry), ST_X(t.dropoff_point::geometry)
		FROM drivers d
		JOIN shifts sh ON sh.driver_id = d.id AND sh.status = 'active' AND sh.location_mode = 'simulated'
		LEFT JOIN driver_positions dp ON dp.driver_id = d.id
		LEFT JOIN LATERAL (
			SELECT o.reference, o.dropoff_point FROM orders o
			LEFT JOIN route_plans rp ON rp.driver_id = d.id AND rp.status = 'active'
			WHERE o.assigned_driver_id = d.id AND o.status IN ('assigned', 'en_route', 'arrived')
			ORDER BY (o.status = 'arrived') DESC, (o.status = 'en_route') DESC,
				COALESCE((SELECT (e.ord)::int FROM jsonb_array_elements(rp.stops) WITH ORDINALITY e(v, ord) WHERE e.v->>'stop_id' = o.id::text), 1000),
				o.window_start
			LIMIT 1) t ON true
		WHERE d.workspace_id = $1 AND d.user_id IS NOT NULL
		ORDER BY d.display_name LIMIT 50`, ws)
	if err != nil {
		s.simError(run, err)
		return
	}
	var drivers []simDriver
	for rows.Next() {
		var d simDriver
		var cLat, cLng, tLat, tLng *float64
		if err := rows.Scan(&d.driverID, &d.userID, &d.name, &d.start.Lat, &d.start.Lng, &cLat, &cLng, &d.targetRef, &tLat, &tLng); err != nil {
			rows.Close()
			s.simError(run, err)
			return
		}
		if cLat != nil {
			d.current = &geo.Point{Lat: *cLat, Lng: *cLng}
		}
		if tLat != nil {
			d.target = &geo.Point{Lat: *tLat, Lng: *tLng}
		}
		drivers = append(drivers, d)
	}
	rows.Close()

	mps := 30.0 * 1000 / 3600 * run.status.Config.SpeedMultiplier
	step := mps * interval.Seconds()
	states := make([]SimDriverState, 0, len(drivers))
	for _, d := range drivers {
		run.mu.Lock()
		cur, ok := run.pos[d.driverID]
		run.mu.Unlock()
		if !ok {
			if d.current != nil {
				cur = *d.current
			} else {
				cur = d.start
			}
		}
		st := SimDriverState{DriverID: d.driverID, Name: d.name, State: "idle"}
		next := cur
		heading := 0.0
		if d.target != nil {
			st.TargetRef = *d.targetRef
			dist := geo.HaversineM(cur, *d.target)
			heading = geo.BearingDeg(cur, *d.target)
			if dist <= 25 {
				st.State = "at_stop"
				next = *d.target
			} else {
				st.State = "moving"
				next = geo.Interpolate(cur, *d.target, math.Min(1, step/dist))
			}
			st.DistanceM = math.Round(geo.HaversineM(next, *d.target))
		}
		now := s.Now().UTC()
		ev := LocationEvent{EventID: uuid.NewString(), RecordedAt: now, Lat: next.Lat, Lng: next.Lng,
			AccuracyM: ptr(8 + rng.Float64()*6), HeadingDeg: ptr(math.Round(heading))}
		if st.State == "moving" {
			ev.SpeedMps = ptr(mps)
		} else {
			ev.SpeedMps = ptr(0.0)
		}
		batch := []LocationEvent{ev}
		run.mu.Lock()
		prev, hadPrev := run.last[d.driverID]
		run.mu.Unlock()
		var dup, ooo bool
		if run.status.Config.Chaos && hadPrev {
			switch rng.Intn(8) {
			case 0: // re-send the previous fix with its original id, as a flaky network would
				batch = append(batch, prev)
				dup = true
			case 1: // a delayed fix from a few seconds ago arriving after a newer one
				late := prev
				late.EventID = uuid.NewString()
				late.RecordedAt = prev.RecordedAt.Add(-3 * time.Second)
				batch = append(batch, late)
				ooo = true
			}
		}
		p := Principal{UserID: d.userID, WorkspaceID: ws, Role: "driver", DriverID: d.driverID, DisplayName: d.name}
		res, err := s.IngestLocations(ctx, p, batch)
		run.mu.Lock()
		run.status.Sent += int64(len(batch))
		if dup {
			run.status.Duplicates++
		}
		if ooo {
			run.status.OutOfOrder++
		}
		if err != nil {
			run.status.Errors++
			run.status.LastError = err.Error()
		} else {
			run.status.Accepted += int64(res.Accepted)
			if ooo && res.Accepted == 2 {
				run.status.Ignored++ // stored in history, not applied to the newest-position projection
			}
			run.pos[d.driverID] = next
			run.last[d.driverID] = ev
		}
		st.LastSentAt = now
		run.mu.Unlock()
		states = append(states, st)
	}
	run.mu.Lock()
	run.status.Drivers = states
	run.mu.Unlock()
}

func (s *Service) simError(run *simRun, err error) {
	if err == context.Canceled || err == context.DeadlineExceeded {
		return
	}
	run.mu.Lock()
	run.status.Errors++
	run.status.LastError = err.Error()
	run.mu.Unlock()
}

// StopAllSims stops every running simulator (demo reset, shutdown).
func (s *Service) StopAllSims() { s.sims.StopAll() }
