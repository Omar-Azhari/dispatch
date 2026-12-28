package app

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/realtime"
)

const relayLockKey = 72_100_002

// WorkerStats feed /readyz and the operations panel.
type WorkerStats struct {
	RelayLeader        atomic.Bool
	RelayPublished     atomic.Int64
	RelayErrors        atomic.Int64
	RelayLastError     atomic.Value // string
	RelayLagMs         atomic.Int64
	NotificationsSent  atomic.Int64
	NotificationsRetry atomic.Int64
	NotificationsDead  atomic.Int64
	RetentionDeleted   atomic.Int64
	RetentionLastRunAt atomic.Int64
}

var Stats WorkerStats

// RunOutboxRelay publishes committed outbox rows to the broker in sequence order. Only the
// instance holding a session-level advisory lock publishes; others wait and retry. Delivery is
// at least once: rows are marked published after the broker accepts them, and clients ignore
// sequence numbers they have already applied.
func (s *Service) RunOutboxRelay(ctx context.Context) {
	backoff := time.Second
	for ctx.Err() == nil {
		err := s.relayAsLeader(ctx)
		Stats.RelayLeader.Store(false)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			Stats.RelayErrors.Add(1)
			Stats.RelayLastError.Store(err.Error())
			s.Log.Warn("outbox relay stopped", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 15*time.Second {
			backoff *= 2
		}
	}
}

func (s *Service) relayAsLeader(ctx context.Context) error {
	conn, err := s.DB.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	var got bool
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, relayLockKey).Scan(&got); err != nil {
		return err
	}
	if !got {
		return nil // another instance is the leader
	}
	defer func() { _, _ = conn.Exec(context.Background(), `SELECT pg_advisory_unlock($1)`, relayLockKey) }()
	Stats.RelayLeader.Store(true)
	if _, err := conn.Exec(ctx, `LISTEN workspace_events`); err != nil {
		return err
	}
	for {
		n, err := s.relayBatch(ctx)
		if err != nil {
			return err
		}
		if n == 500 {
			continue // more waiting
		}
		waitCtx, cancel := context.WithTimeout(ctx, time.Second)
		_, err = conn.Conn().WaitForNotification(waitCtx)
		cancel()
		if ctx.Err() != nil {
			return nil
		}
		if err != nil && waitCtx.Err() == nil {
			return err
		}
	}
}

func (s *Service) relayBatch(ctx context.Context) (int, error) {
	rows, err := s.DB.Query(ctx, `SELECT seq, workspace_id, type, audience_driver_ids::text[], dispatch_only, payload, COALESCE(correlation_id, ''), created_at
		FROM workspace_events WHERE published_at IS NULL ORDER BY seq LIMIT 500`)
	if err != nil {
		return 0, err
	}
	var events []realtime.Event
	for rows.Next() {
		var e realtime.Event
		var payload []byte
		if err := rows.Scan(&e.Seq, &e.WorkspaceID, &e.Type, &e.AudienceDrivers, &e.DispatchOnly, &payload, &e.CorrelationID, &e.At); err != nil {
			rows.Close()
			return 0, err
		}
		e.Data = json.RawMessage(payload)
		events = append(events, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	var published []int64
	for _, e := range events {
		if err := s.Broker.Publish(ctx, e); err != nil {
			if len(published) > 0 {
				_, _ = s.DB.Exec(ctx, `UPDATE workspace_events SET published_at = now() WHERE seq = ANY($1)`, published)
			}
			return 0, fmt.Errorf("broker publish: %w", err)
		}
		published = append(published, e.Seq)
		Stats.RelayLagMs.Store(time.Since(e.At).Milliseconds())
	}
	if len(published) > 0 {
		if _, err := s.DB.Exec(ctx, `UPDATE workspace_events SET published_at = now() WHERE seq = ANY($1)`, published); err != nil {
			return 0, err
		}
		Stats.RelayPublished.Add(int64(len(published)))
	}
	return len(events), nil
}

// Replay returns outbox events after a sequence for one workspace, or ok=false when the gap
// cannot be served (pruned or too large) and the client must reload a snapshot.
func (s *Service) Replay(ctx context.Context, workspaceID string, since int64, limit int) ([]realtime.Event, int64, bool, error) {
	head, err := HeadSeq(ctx, s.DB, workspaceID)
	if err != nil {
		return nil, 0, false, err
	}
	if since > head {
		return nil, head, false, nil // sequence from a previous database; resync
	}
	if since == head {
		return nil, head, true, nil
	}
	var pruned int64
	if err := s.DB.QueryRow(ctx, `SELECT COALESCE((SELECT pruned_through FROM workspace_event_watermarks WHERE workspace_id = $1), 0)`, workspaceID).Scan(&pruned); err != nil {
		return nil, head, false, err
	}
	if since < pruned {
		return nil, head, false, nil // events after the cursor were removed by retention
	}
	var count int
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM workspace_events WHERE workspace_id = $1 AND seq > $2`, workspaceID, since).Scan(&count); err != nil {
		return nil, head, false, err
	}
	if count > limit {
		return nil, head, false, nil
	}
	rows, err := s.DB.Query(ctx, `SELECT seq, workspace_id, type, audience_driver_ids::text[], dispatch_only, payload, COALESCE(correlation_id, ''), created_at
		FROM workspace_events WHERE workspace_id = $1 AND seq > $2 ORDER BY seq`, workspaceID, since)
	if err != nil {
		return nil, head, false, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (realtime.Event, error) {
		var e realtime.Event
		var payload []byte
		err := r.Scan(&e.Seq, &e.WorkspaceID, &e.Type, &e.AudienceDrivers, &e.DispatchOnly, &payload, &e.CorrelationID, &e.At)
		e.Data = json.RawMessage(payload)
		return e, err
	})
	if err != nil {
		return nil, head, false, err
	}
	if len(out) > 0 {
		head = out[len(out)-1].Seq
	}
	return out, head, true, nil
}

// RunNotificationWorker delivers queued simulated push notifications with exponential backoff
// and at most five attempts. Delivery here means a realtime message to the driver's socket; it
// stands in for a push provider and is labelled as simulated in the UI.
func (s *Service) RunNotificationWorker(ctx context.Context) {
	rng := rand.New(rand.NewSource(time.Now().UnixNano()))
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if err := s.notificationBatch(ctx, rng); err != nil && ctx.Err() == nil {
			s.Log.Warn("notification batch failed", "err", err)
		}
	}
}

func (s *Service) notificationBatch(ctx context.Context, rng *rand.Rand) error {
	return s.tx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT n.id, n.workspace_id, d.id, n.kind, n.title, n.body, n.order_id, n.attempts, n.created_at
			FROM notifications n LEFT JOIN drivers d ON d.user_id = n.recipient_user_id AND d.workspace_id = n.workspace_id
			WHERE n.status = 'queued' AND n.next_attempt_at <= now() ORDER BY n.next_attempt_at LIMIT 20 FOR UPDATE OF n SKIP LOCKED`)
		if err != nil {
			return err
		}
		type item struct {
			id, ws, kind, title, body string
			driver, order             *string
			attempts                  int
			created                   time.Time
		}
		var items []item
		for rows.Next() {
			var it item
			if err := rows.Scan(&it.id, &it.ws, &it.driver, &it.kind, &it.title, &it.body, &it.order, &it.attempts, &it.created); err != nil {
				rows.Close()
				return err
			}
			items = append(items, it)
		}
		rows.Close()
		for _, it := range items {
			attempt := it.attempts + 1
			var deliverErr error
			switch {
			case it.driver == nil:
				deliverErr = fmt.Errorf("recipient has no driver profile")
			case s.Cfg.PushFailureRate > 0 && rng.Float64() < s.Cfg.PushFailureRate:
				deliverErr = fmt.Errorf("simulated provider error (SIM_PUSH_FAILURE_RATE=%.2f)", s.Cfg.PushFailureRate)
			}
			if deliverErr == nil {
				payload := map[string]any{"id": it.id, "kind": it.kind, "title": it.title, "body": it.body, "order_id": it.order, "created_at": it.created, "channel": "simulated_push"}
				b, _ := json.Marshal(payload)
				deliverErr = s.Broker.Publish(ctx, realtime.Event{Type: "notification", WorkspaceID: it.ws, At: time.Now().UTC(), Data: b,
					AudienceDrivers: []string{*it.driver}})
			}
			if deliverErr == nil {
				if _, err := tx.Exec(ctx, `UPDATE notifications SET status = 'delivered', attempts = $2, delivered_at = now(), last_error = NULL WHERE id = $1`, it.id, attempt); err != nil {
					return err
				}
				Stats.NotificationsSent.Add(1)
				continue
			}
			if attempt >= 5 {
				if _, err := tx.Exec(ctx, `UPDATE notifications SET status = 'failed', attempts = $2, last_error = $3 WHERE id = $1`, it.id, attempt, deliverErr.Error()); err != nil {
					return err
				}
				Stats.NotificationsDead.Add(1)
				continue
			}
			delay := time.Duration(1<<attempt) * time.Second
			if _, err := tx.Exec(ctx, `UPDATE notifications SET attempts = $2, last_error = $3, next_attempt_at = now() + $4::interval WHERE id = $1`,
				it.id, attempt, deliverErr.Error(), fmt.Sprintf("%d seconds", int(delay.Seconds()))); err != nil {
				return err
			}
			Stats.NotificationsRetry.Add(1)
		}
		return nil
	})
}

// RunRetention prunes data past its retention period once an hour (and at start-up).
func (s *Service) RunRetention(ctx context.Context) {
	for {
		s.RetentionOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Hour):
		}
	}
}

// RetentionOnce runs one pass of every retention step. RunRetention calls it on a timer.
func (s *Service) RetentionOnce(ctx context.Context) {
	steps := []struct {
		name string
		sql  string
		arg  any
	}{
		{"location history", `DELETE FROM driver_location_events WHERE received_at < now() - $1::interval`, fmt.Sprintf("%d seconds", int(s.Cfg.LocationRetention.Seconds()))},
		{"expired sessions", `DELETE FROM sessions WHERE expires_at < now() - $1::interval OR revoked_at < now() - $1::interval`, "1 day"},
		{"sync idempotency records", `DELETE FROM sync_results WHERE created_at < now() - $1::interval`, "30 days"},
	}
	// Outbox pruning also advances each workspace's watermark, in the same statement, so a
	// realtime client resuming from before the watermark is told to reload a snapshot.
	var pruned int64
	err := s.DB.QueryRow(ctx, `WITH gone AS (
			DELETE FROM workspace_events WHERE published_at IS NOT NULL AND created_at < now() - $1::interval
			RETURNING workspace_id, seq
		), marks AS (
			INSERT INTO workspace_event_watermarks (workspace_id, pruned_through)
			SELECT workspace_id, max(seq) FROM gone GROUP BY workspace_id
			ON CONFLICT (workspace_id) DO UPDATE
				SET pruned_through = GREATEST(workspace_event_watermarks.pruned_through, EXCLUDED.pruned_through)
			RETURNING 1
		)
		SELECT count(*) FROM gone`, fmt.Sprintf("%d seconds", int(s.Cfg.EventRetention.Seconds()))).Scan(&pruned)
	if err != nil {
		if ctx.Err() == nil {
			s.Log.Warn("retention step failed", "step", "published outbox events", "err", err)
		}
	} else if pruned > 0 {
		Stats.RetentionDeleted.Add(pruned)
		s.Log.Info("retention", "step", "published outbox events", "deleted", pruned)
	}
	for _, st := range steps {
		tag, err := s.DB.Exec(ctx, st.sql, st.arg)
		if err != nil {
			if ctx.Err() == nil {
				s.Log.Warn("retention step failed", "step", st.name, "err", err)
			}
			continue
		}
		if n := tag.RowsAffected(); n > 0 {
			Stats.RetentionDeleted.Add(n)
			s.Log.Info("retention pruned rows", "step", st.name, "rows", n)
		}
	}
	Stats.RetentionLastRunAt.Store(time.Now().Unix())
}
