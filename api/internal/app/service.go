// Package app implements the use cases of Dispatch on top of PostgreSQL. Every state change runs
// in one transaction that also writes the audit row and the outbox event, so the dashboard, the
// audit trail and the realtime stream can never disagree about what happened.
package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/config"
	"github.com/Omar-Azhari/dispatch/api/internal/realtime"
	"github.com/Omar-Azhari/dispatch/api/internal/routing"
	"github.com/Omar-Azhari/dispatch/api/internal/storage"
)

type Service struct {
	DB       *pgxpool.Pool
	Log      *slog.Logger
	Cfg      config.Config
	Broker   realtime.Broker
	Hub      *realtime.Hub
	Presence realtime.Presence
	Store    storage.Store
	Now      func() time.Time

	locations *LocationFanout
	sims      *SimRegistry
}

func New(db *pgxpool.Pool, log *slog.Logger, cfg config.Config, broker realtime.Broker, hub *realtime.Hub, presence realtime.Presence, store storage.Store) *Service {
	s := &Service{DB: db, Log: log, Cfg: cfg, Broker: broker, Hub: hub, Presence: presence, Store: store, Now: time.Now}
	s.locations = NewLocationFanout(broker, log)
	s.sims = NewSimRegistry()
	return s
}

// Principal is the authenticated caller. DriverID is set only for the driver role and always
// comes from the session, never from request input.
type Principal struct {
	UserID      string `json:"user_id"`
	Email       string `json:"email"`
	DisplayName string `json:"display_name"`
	WorkspaceID string `json:"workspace_id"`
	Role        string `json:"role"`
	DriverID    string `json:"driver_id,omitempty"`
	SessionID   string `json:"-"`
	SessionKind string `json:"-"`
	CSRFToken   string `json:"-"`
}

func (p Principal) IsDispatcher() bool { return p.Role == "dispatcher" }
func (p Principal) IsDriver() bool     { return p.Role == "driver" }
func (p Principal) CanRead() bool      { return p.Role == "dispatcher" || p.Role == "viewer" }

type ctxKey int

const correlationKey ctxKey = 1

func WithCorrelation(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, correlationKey, id)
}

func Correlation(ctx context.Context) string {
	v, _ := ctx.Value(correlationKey).(string)
	return v
}

// Settings are per-workspace tunables stored in workspaces.settings.
type Settings struct {
	SpeedKmh        float64 `json:"speed_kmh"`
	DetourFactor    float64 `json:"detour_factor"`
	LiveWithinS     int     `json:"live_within_s"`
	StaleAfterS     int     `json:"stale_after_s"`
	Basemap         string  `json:"basemap"` // "openfreemap" | "schematic"
	ReferencePrefix string  `json:"reference_prefix"`
}

var DefaultSettings = Settings{SpeedKmh: 25, DetourFactor: 1.3, LiveWithinS: 30, StaleAfterS: 120, Basemap: "openfreemap", ReferencePrefix: "NS"}

type Workspace struct {
	ID       string         `json:"id"`
	Slug     string         `json:"slug"`
	Name     string         `json:"name"`
	Timezone string         `json:"timezone"`
	IsDemo   bool           `json:"is_demo"`
	Settings Settings       `json:"settings"`
	Location *time.Location `json:"-"`
}

func (s *Service) Workspace(ctx context.Context, q querier, id string) (Workspace, error) {
	var w Workspace
	var raw []byte
	err := q.QueryRow(ctx, `SELECT id, slug, name, timezone, is_demo, settings FROM workspaces WHERE id = $1`, id).
		Scan(&w.ID, &w.Slug, &w.Name, &w.Timezone, &w.IsDemo, &raw)
	if err != nil {
		return w, notFound(err, "workspace")
	}
	w.Settings = DefaultSettings
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &w.Settings)
	}
	w.Location, err = time.LoadLocation(w.Timezone)
	if err != nil {
		w.Location = time.UTC
	}
	return w, nil
}

func (s *Service) estimator(set Settings) routing.Estimator {
	sl := routing.StraightLine{SpeedKmh: set.SpeedKmh, DetourFactor: set.DetourFactor}
	if s.Cfg.OSRMURL != "" {
		return routing.OSRM{BaseURL: s.Cfg.OSRMURL, Timeout: s.Cfg.OSRMTimeout, Fallback: sl}
	}
	return sl
}

// querier is satisfied by *pgxpool.Pool and pgx.Tx.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

type pgxTx = pgx.Tx

func (s *Service) tx(ctx context.Context, fn func(tx pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, s.DB, fn)
}

func notFound(err error, what string) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return apperr.NotFound(what)
	}
	return err
}

func isUniqueViolation(err error, constraint string) bool {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" {
		return constraint == "" || pg.ConstraintName == constraint
	}
	return false
}

func isInvalidUUID(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "22P02"
}

type emitOpts struct {
	Drivers      []string
	DispatchOnly bool
}

// emit appends an event to the workspace outbox inside tx. It takes a per-workspace transaction
// advisory lock first so that, within one workspace, sequence order equals commit order. Call it
// last in the transaction to keep the lock short.
func emit(ctx context.Context, tx pgx.Tx, workspaceID, typ string, payload any, o emitOpts) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1::text, 7101))`, workspaceID); err != nil {
		return err
	}
	drivers := o.Drivers
	if drivers == nil {
		drivers = []string{}
	}
	_, err = tx.Exec(ctx, `INSERT INTO workspace_events (workspace_id, type, audience_driver_ids, dispatch_only, payload, correlation_id)
		VALUES ($1, $2, $3::uuid[], $4, $5, NULLIF($6, ''))`, workspaceID, typ, drivers, o.DispatchOnly, b, Correlation(ctx))
	return err
}

func audit(ctx context.Context, tx pgx.Tx, p Principal, action, entityType, entityID, summary string, before, after any) error {
	var bj, aj []byte
	if before != nil {
		bj, _ = json.Marshal(before)
	}
	if after != nil {
		aj, _ = json.Marshal(after)
	}
	var actor any
	if p.UserID != "" {
		actor = p.UserID
	}
	var ent any
	if entityID != "" {
		ent = entityID
	}
	_, err := tx.Exec(ctx, `INSERT INTO audit_log (workspace_id, actor_user_id, actor_role, action, entity_type, entity_id, summary, before, after, correlation_id)
		VALUES ($1, $2, NULLIF($3, ''), $4, $5, $6, $7, $8, $9, NULLIF($10, ''))`,
		p.WorkspaceID, actor, p.Role, action, entityType, ent, summary, bj, aj, Correlation(ctx))
	return err
}

// enqueueNotification queues a simulated push to the driver's user account, if they have one.
func enqueueNotification(ctx context.Context, tx pgx.Tx, workspaceID, driverID, orderID, kind, title, body string) error {
	_, err := tx.Exec(ctx, `INSERT INTO notifications (workspace_id, recipient_user_id, order_id, kind, title, body)
		SELECT $1, d.user_id, $3, $4, $5, $6 FROM drivers d WHERE d.id = $2 AND d.workspace_id = $1 AND d.user_id IS NOT NULL`,
		workspaceID, driverID, orderID, kind, title, body)
	return err
}

// HeadSeq returns the newest outbox sequence for a workspace.
func HeadSeq(ctx context.Context, q querier, workspaceID string) (int64, error) {
	var seq int64
	err := q.QueryRow(ctx, `SELECT COALESCE(max(seq), 0) FROM workspace_events WHERE workspace_id = $1`, workspaceID).Scan(&seq)
	return seq, err
}

func ptr[T any](v T) *T { return &v }

func fmtKm(m float64) string { return fmt.Sprintf("%.1f km", m/1000) }
