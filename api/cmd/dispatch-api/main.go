// Command dispatch-api runs the Dispatch API server and its maintenance subcommands.
//
//	dispatch-api            serve (migrates first)
//	dispatch-api migrate    apply pending migrations and exit
//	dispatch-api seed       reset and seed the synthetic demo data (DEMO_MODE only)
//	dispatch-api healthcheck  exit 0 if the local server answers /healthz (for container probes)
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // the demo displays Australia/Melbourne; do not depend on host tzdata

	"github.com/Omar-Azhari/dispatch/api/internal/app"
	"github.com/Omar-Azhari/dispatch/api/internal/config"
	"github.com/Omar-Azhari/dispatch/api/internal/db"
	"github.com/Omar-Azhari/dispatch/api/internal/httpapi"
	"github.com/Omar-Azhari/dispatch/api/internal/realtime"
	"github.com/Omar-Azhari/dispatch/api/internal/seed"
	"github.com/Omar-Azhari/dispatch/api/internal/storage"
)

func main() {
	if err := run(); err != nil {
		slog.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		return healthcheck(cfg.Addr)
	}
	level := slog.LevelInfo
	switch strings.ToLower(cfg.LogLevel) {
	case "debug":
		level = slog.LevelDebug
	case "warn":
		level = slog.LevelWarn
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
	slog.SetDefault(log)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := db.Connect(ctx, cfg.DatabaseURL, cfg.DBMaxConns)
	if err != nil {
		return err
	}
	defer pool.Close()

	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	applied, err := db.Migrate(ctx, pool)
	if err != nil {
		return fmt.Errorf("migrate: %w", err)
	}
	if len(applied) > 0 {
		log.Info("applied migrations", "versions", applied)
	}
	switch cmd {
	case "migrate":
		log.Info("migrations up to date")
		return nil
	case "seed":
		if !cfg.DemoMode {
			return errors.New("refusing to seed demo data with DEMO_MODE=false")
		}
		if err := seed.Run(ctx, pool, time.Now(), cfg.StorageDir); err != nil {
			return err
		}
		log.Info("demo data seeded", "password_hint", "see README: demo accounts")
		return nil
	case "serve":
	default:
		return fmt.Errorf("unknown command %q (serve, migrate, seed)", cmd)
	}

	var broker realtime.Broker
	var presence realtime.Presence
	if cfg.RedisURL != "" {
		rb, err := realtime.NewRedisBroker(cfg.RedisURL, log)
		if err != nil {
			return err
		}
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err = rb.Ping(pctx)
		cancel()
		if err != nil {
			log.Warn("redis not reachable at start-up; realtime will retry", "err", err)
		}
		defer rb.Close()
		broker, presence = rb, realtime.RedisPresence{Client: rb.Client()}
	} else {
		log.Warn("REDIS_URL not set: using in-memory broker and presence (single instance only)")
		broker, presence = realtime.NewMemoryBroker(), realtime.NewMemoryPresence()
	}
	if err := os.MkdirAll(cfg.StorageDir, 0o750); err != nil {
		return err
	}
	store := storage.Local{Root: cfg.StorageDir}
	hub := realtime.NewHub()
	svc := app.New(pool, log, cfg, broker, hub, presence, store)

	workers, cancelWorkers := context.WithCancel(context.Background())
	defer cancelWorkers()
	done := make(chan struct{}, 5)
	spawn := func(name string, fn func(context.Context)) {
		go func() {
			defer func() { done <- struct{}{} }()
			fn(workers)
			log.Info("worker stopped", "worker", name)
		}()
	}
	spawn("hub", func(c context.Context) {
		hub.Run(c, broker, func(err error) { log.Warn("broker subscription lost; retrying", "err", err) })
	})
	spawn("outbox-relay", svc.RunOutboxRelay)
	spawn("location-fanout", func(c context.Context) { svc.Locations().Run(c, time.Second) })
	spawn("notifications", svc.RunNotificationWorker)
	spawn("retention", svc.RunRetention)

	api := httpapi.NewServer(svc, hub, cfg, log)
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}
	errCh := make(chan error, 1)
	go func() {
		log.Info("dispatch-api listening", "addr", cfg.Addr, "demo_mode", cfg.DemoMode, "broker", broker.Name(), "web_dist", cfg.WebDistDir)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	select {
	case <-ctx.Done():
		log.Info("shutdown signal received")
	case err := <-errCh:
		return err
	}

	// Graceful shutdown: stop accepting, tell sockets to reconnect, drain requests, then stop
	// workers. Outbox rows not yet published stay in the table and the next leader sends them.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	api.Shutdown()
	svc.StopAllSims()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Warn("http shutdown", "err", err)
	}
	cancelWorkers()
	for i := 0; i < 5; i++ {
		select {
		case <-done:
		case <-shutdownCtx.Done():
			log.Warn("workers did not stop in time")
			return nil
		}
	}
	log.Info("shutdown complete")
	return nil
}

// healthcheck probes the server's liveness endpoint. Distroless images have no curl, so the
// container health check runs the binary itself.
func healthcheck(addr string) error {
	host := addr
	if strings.HasPrefix(host, "0.0.0.0:") || strings.HasPrefix(host, ":") {
		host = "127.0.0.1:" + host[strings.LastIndex(host, ":")+1:]
	}
	c := http.Client{Timeout: 2 * time.Second}
	res, err := c.Get("http://" + host + "/healthz")
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("healthz returned %d", res.StatusCode)
	}
	return nil
}
