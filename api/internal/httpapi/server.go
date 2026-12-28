// Package httpapi exposes the REST + WebSocket API under /api/v1 and, optionally, the built web
// dashboard. Request flow: request id → logging → recover → security headers → session → CSRF →
// role check → handler → app service.
package httpapi

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"golang.org/x/time/rate"

	"github.com/Omar-Azhari/dispatch/api/internal/app"
	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/config"
	"github.com/Omar-Azhari/dispatch/api/internal/db"
	"github.com/Omar-Azhari/dispatch/api/internal/realtime"
	"github.com/Omar-Azhari/dispatch/api/internal/seed"
)

type Server struct {
	svc      *app.Service
	hub      *realtime.Hub
	cfg      config.Config
	log      *slog.Logger
	shutdown chan struct{}

	loginLimiter    *limiter
	apiLimiter      *limiter
	locationLimiter *limiter
}

func NewServer(svc *app.Service, hub *realtime.Hub, cfg config.Config, log *slog.Logger) *Server {
	loginBurst := cfg.LoginBurst
	if loginBurst <= 0 {
		loginBurst = 10
	}
	return &Server{
		svc: svc, hub: hub, cfg: cfg, log: log, shutdown: make(chan struct{}),
		loginLimiter:    newLimiter(rate.Every(6*time.Second), loginBurst),
		apiLimiter:      newLimiter(rate.Limit(30), 120),
		locationLimiter: newLimiter(rate.Limit(4), 40),
	}
}

// Shutdown tells open sockets to close with "going away" so clients reconnect elsewhere.
func (s *Server) Shutdown() { close(s.shutdown) }

func (s *Server) Handler() http.Handler {
	r := chi.NewRouter()
	r.Use(withRequestID, logRequests(s.log), recoverer(s.log), securityHeaders)

	r.Get("/healthz", s.handleHealth)
	r.Get("/readyz", s.handleReady)

	r.Route("/api/v1", func(r chi.Router) {
		r.Use(s.authenticate)
		r.With(s.loginLimiter.middleware(func(r *http.Request) string { return clientIP(r) })).Post("/auth/login", s.handleLogin)
		r.Get("/meta", s.handleMeta)

		r.Group(func(r chi.Router) {
			r.Use(requireAuth, s.apiLimiter.middleware(func(r *http.Request) string { return principal(r).SessionID }), s.csrf)
			r.Post("/auth/logout", s.handleLogout)
			r.Get("/me", s.handleMe)
			r.Get("/realtime", s.handleRealtime)

			// Dashboard: dispatchers and viewers read, dispatchers write.
			r.Group(func(r chi.Router) {
				r.Use(requireRole("dispatcher", "viewer"))
				r.Get("/board", s.handleBoard)
				r.Get("/orders", s.handleListOrders)
				r.Get("/orders/{id}", s.handleOrderDetail)
				r.Get("/orders/{id}/candidates", s.handleCandidates)
				r.Get("/drivers", s.handleListDrivers)
				r.Get("/drivers/{id}", s.handleDriverDetail)
				r.Get("/drivers/{id}/routes", s.handleRouteHistory)
				r.Post("/drivers/{id}/routes/propose", s.handleProposeRoute)
				r.Post("/drivers/{id}/routes/evaluate", s.handleEvaluateRoute)
				r.Get("/conflicts", s.handleListConflicts)
				r.Get("/history", s.handleHistory)
				r.Get("/reports/summary", s.handleReport)
				r.Get("/reports/orders.csv", s.handleExport)
				r.Get("/notifications/log", s.handleNotificationLog)
				r.Get("/simulator", s.handleSimStatus)
				r.Get("/ops", s.handleOps)
			})
			r.Group(func(r chi.Router) {
				r.Use(requireRole("dispatcher"))
				r.Post("/orders", s.handleCreateOrder)
				r.Patch("/orders/{id}", s.handleUpdateOrder)
				r.Post("/orders/{id}/assign", s.handleAssign)
				r.Post("/orders/{id}/unassign", s.handleUnassign)
				r.Post("/orders/{id}/cancel", s.handleCancel)
				r.Post("/orders/{id}/requeue", s.handleRequeue)
				r.Patch("/drivers/{id}", s.handleSetAvailability)
				r.Post("/drivers/{id}/routes", s.handleSaveRoute)
				r.Post("/conflicts/{id}/resolve", s.handleResolveConflict)
				r.Patch("/settings", s.handleUpdateSettings)
				r.Post("/simulator/start", s.handleSimStart)
				r.Post("/simulator/stop", s.handleSimStop)
				r.Post("/demo/reset", s.handleDemoReset)
			})
			// Proof images: any role, scoped inside the service.
			r.Get("/orders/{id}/proofs/{proofId}", s.handleGetProof)

			// Driver-scoped endpoints. The driver id always comes from the session.
			r.Route("/driver", func(r chi.Router) {
				r.Use(requireRole("driver"))
				r.Get("/today", s.handleDriverToday)
				r.Post("/shift/start", s.handleStartShift)
				r.Post("/shift/end", s.handleEndShift)
				r.Post("/sync", s.handleSync)
				r.With(s.locationLimiter.middleware(func(r *http.Request) string { return principal(r).DriverID })).Post("/locations", s.handleLocations)
				r.Post("/orders/{id}/proofs", s.handleUploadProof)
				r.Post("/conflicts/{id}/ack", s.handleAckConflict)
				r.Get("/notifications", s.handleDriverNotifications)
				r.Post("/notifications/read", s.handleNotificationsRead)
			})
		})
		r.NotFound(func(w http.ResponseWriter, r *http.Request) { writeError(w, r, apperr.NotFound("endpoint")) })
		r.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
			writeError(w, r, apperr.New(http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed."))
		})
	})

	r.Get("/api/openapi.yaml", s.handleOpenAPI)
	if s.cfg.WebDistDir != "" {
		r.Handle("/*", spaHandler(s.cfg.WebDistDir))
	}
	return r
}

func spaHandler(dir string) http.Handler {
	fs := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := filepath.Join(dir, filepath.FromSlash(filepath.Clean("/"+r.URL.Path)))
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			if strings.HasPrefix(r.URL.Path, "/assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			w.Header().Set("Content-Security-Policy", cspHeader)
			fs.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Security-Policy", cspHeader)
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeFile(w, r, filepath.Join(dir, "index.html"))
	})
}

// cspHeader allows the opt-in OpenFreeMap basemap; everything else is same-origin.
const cspHeader = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://tiles.openfreemap.org; " +
	"font-src 'self'; connect-src 'self' ws: wss: https://tiles.openfreemap.org; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// handleReady reports dependency health. It returns 503 when the database is unreachable or
// migrations are pending; a broker outage is reported as degraded (realtime falls back to the
// outbox replay on reconnect) and also returns 503 so a load balancer drains the instance.
func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	checks := map[string]any{}
	ok := true
	if err := s.svc.DB.Ping(ctx); err != nil {
		checks["database"] = "error: " + err.Error()
		ok = false
	} else {
		checks["database"] = "ok"
		if pending, err := db.PendingMigrations(ctx, s.svc.DB); err != nil || len(pending) > 0 {
			checks["migrations"] = map[string]any{"pending": pending}
			ok = false
		} else {
			checks["migrations"] = "ok"
		}
	}
	if err := s.svc.Broker.Ping(ctx); err != nil {
		checks["broker"] = s.svc.Broker.Name() + " error: " + err.Error()
		ok = false
	} else {
		checks["broker"] = s.svc.Broker.Name() + " ok"
	}
	checks["outbox_relay_leader"] = app.Stats.RelayLeader.Load()
	status := http.StatusOK
	state := "ready"
	if !ok {
		status, state = http.StatusServiceUnavailable, "not_ready"
	}
	writeJSON(w, status, map[string]any{"status": state, "checks": checks})
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"demo_mode":       s.cfg.DemoMode,
		"routing":         map[bool]string{true: "osrm (opt-in) with straight-line fallback", false: "straight-line estimate"}[s.cfg.OSRMURL != ""],
		"broker":          s.svc.Broker.Name(),
		"storage":         s.svc.Store.Name(),
		"max_proof_bytes": s.cfg.MaxProofBytes,
		"demo_accounts":   demoAccounts(s.cfg.DemoMode),
	})
}

func demoAccounts(demo bool) []map[string]string {
	if !demo {
		return nil
	}
	return []map[string]string{
		{"email": "dispatcher@northside.example", "role": "dispatcher", "workspace": "Northside Couriers (demo)"},
		{"email": "viewer@northside.example", "role": "viewer", "workspace": "Northside Couriers (demo)"},
		{"email": "amira@northside.example", "role": "driver", "workspace": "Northside Couriers (demo)"},
		{"email": "ben@northside.example", "role": "driver", "workspace": "Northside Couriers (demo)"},
		{"email": "chloe@northside.example", "role": "driver", "workspace": "Northside Couriers (demo)"},
		{"email": "dispatcher@bayside.example", "role": "dispatcher", "workspace": "Bayside Freight (demo)"},
	}
}

func (s *Server) handleOps(w http.ResponseWriter, r *http.Request) {
	last, _ := app.Stats.RelayLastError.Load().(string)
	writeJSON(w, http.StatusOK, map[string]any{
		"hub": s.hub.Stats(),
		"relay": map[string]any{
			"leader": app.Stats.RelayLeader.Load(), "published": app.Stats.RelayPublished.Load(),
			"errors": app.Stats.RelayErrors.Load(), "last_error": last, "last_lag_ms": app.Stats.RelayLagMs.Load(),
		},
		"notifications": map[string]any{
			"delivered": app.Stats.NotificationsSent.Load(), "retried": app.Stats.NotificationsRetry.Load(), "failed": app.Stats.NotificationsDead.Load(),
		},
		"retention": map[string]any{"deleted_rows": app.Stats.RetentionDeleted.Load(), "last_run_unix": app.Stats.RetentionLastRunAt.Load()},
		"broker":    s.svc.Broker.Name(),
	})
}

func (s *Server) handleDemoReset(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.DemoMode {
		writeError(w, r, apperr.Forbidden("Demo reset is disabled outside demo mode."))
		return
	}
	s.svc.StopAllSims()
	if err := seed.Run(r.Context(), s.svc.DB, time.Now(), s.cfg.StorageDir); err != nil {
		writeError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "reset"})
}

func (s *Server) headSeq(ctx context.Context, ws string) (int64, error) {
	return app.HeadSeq(ctx, s.svc.DB, ws)
}

func queryInt(r *http.Request, key string, def int) int {
	if v := r.URL.Query().Get(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func splitCSV(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

var _ = io.EOF
