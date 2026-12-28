package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/domain"
	"github.com/Omar-Azhari/dispatch/api/internal/realtime"
)

type LocationEvent struct {
	EventID    string    `json:"event_id"`
	RecordedAt time.Time `json:"recorded_at"`
	Lat        float64   `json:"lat"`
	Lng        float64   `json:"lng"`
	AccuracyM  *float64  `json:"accuracy_m"`
	SpeedMps   *float64  `json:"speed_mps"`
	HeadingDeg *float64  `json:"heading_deg"`
}

type LocationRejection struct {
	EventID string `json:"event_id"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type LocationResult struct {
	Received          int                 `json:"received"`
	Accepted          int                 `json:"accepted"`
	Duplicates        int                 `json:"duplicates"`
	Rejected          []LocationRejection `json:"rejected"`
	ProjectionUpdated bool                `json:"projection_updated"`
	OutOfOrder        int                 `json:"out_of_order"`
	Source            string              `json:"source"`
}

const maxLocationBatch = 50

// IngestLocations validates and stores a batch of position fixes for the calling driver.
//
//   - driver_id and shift come from the session and the active shift, never from the payload;
//   - fixes outside an active, consented shift are refused;
//   - event ids are unique per driver, so a replayed batch is stored once;
//   - history keeps every accepted fix, while the newest-position projection only moves forward in
//     recorded time, so late or out-of-order fixes never move a pin backwards.
func (s *Service) IngestLocations(ctx context.Context, p Principal, events []LocationEvent) (LocationResult, error) {
	res := LocationResult{Received: len(events), Rejected: []LocationRejection{}}
	if err := s.requireDriver(p); err != nil {
		return res, err
	}
	if len(events) == 0 {
		return res, apperr.Validation("No location events.", map[string]string{"events": "required"})
	}
	if len(events) > maxLocationBatch {
		return res, apperr.Validation("At most 50 location events per batch.", map[string]string{"events": "too many"})
	}
	var shiftID, mode string
	var startedAt time.Time
	err := s.DB.QueryRow(ctx, `SELECT id, location_mode, started_at FROM shifts WHERE workspace_id = $1 AND driver_id = $2 AND status = 'active'
		AND location_consent_at IS NOT NULL`, p.WorkspaceID, p.DriverID).Scan(&shiftID, &mode, &startedAt)
	if err == pgx.ErrNoRows {
		return res, apperr.Conflict("no_active_shift", "Location is only accepted during an active shift with consent.")
	}
	if err != nil {
		return res, err
	}
	res.Source = mode
	now := s.Now()
	var ok []LocationEvent
	for _, e := range events {
		if _, err := uuid.Parse(e.EventID); err != nil {
			res.Rejected = append(res.Rejected, LocationRejection{e.EventID, "invalid_event_id", "event_id must be a UUID."})
			continue
		}
		if msg := domain.ValidateCoordinate(e.Lat, e.Lng, domain.MelbourneMetro); msg != "" {
			res.Rejected = append(res.Rejected, LocationRejection{e.EventID, "invalid_coordinate", msg})
			continue
		}
		if e.RecordedAt.After(now.Add(30 * time.Second)) {
			res.Rejected = append(res.Rejected, LocationRejection{e.EventID, "future_timestamp", "recorded_at is in the future."})
			continue
		}
		if e.RecordedAt.Before(startedAt.Add(-5*time.Second)) || now.Sub(e.RecordedAt) > time.Hour {
			res.Rejected = append(res.Rejected, LocationRejection{e.EventID, "outside_shift", "recorded_at is outside the active shift or older than one hour."})
			continue
		}
		if e.AccuracyM != nil && (*e.AccuracyM < 0 || *e.AccuracyM > 10000) {
			e.AccuracyM = nil
		}
		if e.SpeedMps != nil && (*e.SpeedMps < 0 || *e.SpeedMps > 70) {
			e.SpeedMps = nil
		}
		if e.HeadingDeg != nil && (*e.HeadingDeg < 0 || *e.HeadingDeg >= 360) {
			e.HeadingDeg = nil
		}
		ok = append(ok, e)
	}
	if len(ok) == 0 {
		return res, nil
	}

	var newest *LocationEvent
	err = s.tx(ctx, func(tx pgx.Tx) error {
		batch := &pgx.Batch{}
		for _, e := range ok {
			batch.Queue(`INSERT INTO driver_location_events (workspace_id, driver_id, shift_id, event_id, recorded_at, point, accuracy_m, speed_mps, heading_deg, source)
				VALUES ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($7, $6), 4326)::geography, $8, $9, $10, $11)
				ON CONFLICT (driver_id, event_id) DO NOTHING`,
				p.WorkspaceID, p.DriverID, shiftID, e.EventID, e.RecordedAt.UTC(), round6(e.Lat), round6(e.Lng), e.AccuracyM, e.SpeedMps, e.HeadingDeg, mode)
		}
		br := tx.SendBatch(ctx, batch)
		for i := range ok {
			tag, err := br.Exec()
			if err != nil {
				br.Close()
				return err
			}
			if tag.RowsAffected() == 1 {
				res.Accepted++
				if newest == nil || ok[i].RecordedAt.After(newest.RecordedAt) {
					e := ok[i]
					newest = &e
				}
			} else {
				res.Duplicates++
			}
		}
		if err := br.Close(); err != nil {
			return err
		}
		if newest == nil {
			return nil
		}
		tag, err := tx.Exec(ctx, `INSERT INTO driver_positions (driver_id, workspace_id, shift_id, event_id, point, recorded_at, accuracy_m, source)
			VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($6, $5), 4326)::geography, $7, $8, $9)
			ON CONFLICT (driver_id) DO UPDATE SET shift_id = EXCLUDED.shift_id, event_id = EXCLUDED.event_id, point = EXCLUDED.point,
				recorded_at = EXCLUDED.recorded_at, received_at = now(), accuracy_m = EXCLUDED.accuracy_m, source = EXCLUDED.source
			WHERE driver_positions.recorded_at < EXCLUDED.recorded_at`,
			p.DriverID, p.WorkspaceID, shiftID, newest.EventID, round6(newest.Lat), round6(newest.Lng), newest.RecordedAt.UTC(), newest.AccuracyM, mode)
		if err != nil {
			return err
		}
		res.ProjectionUpdated = tag.RowsAffected() == 1
		if !res.ProjectionUpdated {
			res.OutOfOrder = 1
		}
		return nil
	})
	if err != nil {
		return res, err
	}
	if res.ProjectionUpdated && newest != nil {
		var acc *float32
		if newest.AccuracyM != nil {
			a := float32(*newest.AccuracyM)
			acc = &a
		}
		s.locations.Offer(p.WorkspaceID, Position{DriverID: p.DriverID, Lat: round6(newest.Lat), Lng: round6(newest.Lng),
			RecordedAt: newest.RecordedAt.UTC(), AccuracyM: acc, Source: mode})
	}
	return res, nil
}

// LocationFanout coalesces position updates and publishes at most one batch per workspace per
// interval, which bounds broadcast frequency no matter how fast fixes arrive.
type LocationFanout struct {
	mu      sync.Mutex
	pending map[string]map[string]Position
	broker  realtime.Broker
	log     *slog.Logger
}

func NewLocationFanout(b realtime.Broker, log *slog.Logger) *LocationFanout {
	return &LocationFanout{pending: map[string]map[string]Position{}, broker: b, log: log}
}

func (f *LocationFanout) Offer(workspaceID string, pos Position) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m, ok := f.pending[workspaceID]
	if !ok {
		m = map[string]Position{}
		f.pending[workspaceID] = m
	}
	if prev, ok := m[pos.DriverID]; !ok || pos.RecordedAt.After(prev.RecordedAt) {
		m[pos.DriverID] = pos
	}
}

func (f *LocationFanout) flush(ctx context.Context) {
	f.mu.Lock()
	batches := f.pending
	f.pending = map[string]map[string]Position{}
	f.mu.Unlock()
	for ws, m := range batches {
		list := make([]Position, 0, len(m))
		for _, p := range m {
			list = append(list, p)
		}
		b, _ := json.Marshal(list)
		if err := f.broker.Publish(ctx, realtime.Event{Type: "driver.locations", WorkspaceID: ws, At: time.Now().UTC(), Data: b, Ephemeral: true}); err != nil {
			f.log.Warn("location broadcast failed", "err", err)
		}
	}
}

// Run flushes every interval until ctx ends.
func (f *LocationFanout) Run(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			f.flush(ctx)
		}
	}
}

func (s *Service) Locations() *LocationFanout { return s.locations }
