// Package config reads process configuration from environment variables.
package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Addr              string
	DatabaseURL       string
	DBMaxConns        int32
	RedisURL          string // empty: in-memory broker and presence (single process only)
	DemoMode          bool   // enables simulator controls and /demo/reset
	AllowedOrigins    []string
	CookieSecure      bool
	SessionTTL        time.Duration
	StorageDir        string
	MaxProofBytes     int64
	LoginBurst        int    // sign-in attempts allowed at once per IP and per email; refills at one per 6 s
	WebDistDir        string // optional: serve the built web app from this directory
	OSRMURL           string // optional road routing adapter; empty means straight-line estimates
	OSRMTimeout       time.Duration
	LocationRetention time.Duration
	EventRetention    time.Duration
	LogLevel          string
	PushFailureRate   float64 // simulated push adapter failure probability, for demonstrating retries
}

func Load() (Config, error) {
	c := Config{
		Addr:              env("DISPATCH_ADDR", "127.0.0.1:8088"),
		DatabaseURL:       env("DATABASE_URL", "postgres://dispatch:dispatch_local_dev@127.0.0.1:55432/dispatch?sslmode=disable"),
		DBMaxConns:        int32(envInt("DB_MAX_CONNS", 20)),
		RedisURL:          env("REDIS_URL", ""),
		DemoMode:          envBool("DEMO_MODE", true),
		AllowedOrigins:    splitList(env("ALLOWED_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173,http://localhost:8088,http://127.0.0.1:8088")),
		CookieSecure:      envBool("COOKIE_SECURE", false),
		SessionTTL:        envDuration("SESSION_TTL", 12*time.Hour),
		StorageDir:        env("STORAGE_DIR", "./data/objects"),
		MaxProofBytes:     int64(envInt("MAX_PROOF_BYTES", 2*1024*1024)),
		LoginBurst:        envInt("LOGIN_BURST", 10),
		WebDistDir:        env("WEB_DIST_DIR", ""),
		OSRMURL:           env("OSRM_URL", ""),
		OSRMTimeout:       envDuration("OSRM_TIMEOUT", 3*time.Second),
		LocationRetention: envDuration("LOCATION_RETENTION", 7*24*time.Hour),
		EventRetention:    envDuration("EVENT_RETENTION", 48*time.Hour),
		LogLevel:          env("LOG_LEVEL", "info"),
		PushFailureRate:   envFloat("SIM_PUSH_FAILURE_RATE", 0),
	}
	if c.DatabaseURL == "" {
		return c, fmt.Errorf("DATABASE_URL is required")
	}
	// The database caps proof_attachments.size_bytes at 2 MiB; keep the setting inside that.
	if c.MaxProofBytes <= 0 || c.MaxProofBytes > 2*1024*1024 {
		return c, fmt.Errorf("MAX_PROOF_BYTES must be between 1 and 2097152")
	}
	if c.LoginBurst < 1 || c.LoginBurst > 1000 {
		return c, fmt.Errorf("LOGIN_BURST must be between 1 and 1000")
	}
	if c.PushFailureRate < 0 || c.PushFailureRate > 1 {
		return c, fmt.Errorf("SIM_PUSH_FAILURE_RATE must be between 0 and 1")
	}
	return c, nil
}

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return def
}

func envInt(key string, def int) int {
	if v, ok := os.LookupEnv(key); ok {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func envFloat(key string, def float64) float64 {
	if v, ok := os.LookupEnv(key); ok {
		if n, err := strconv.ParseFloat(v, 64); err == nil {
			return n
		}
	}
	return def
}

func envBool(key string, def bool) bool {
	if v, ok := os.LookupEnv(key); ok {
		if b, err := strconv.ParseBool(v); err == nil {
			return b
		}
	}
	return def
}

func envDuration(key string, def time.Duration) time.Duration {
	if v, ok := os.LookupEnv(key); ok {
		if d, err := time.ParseDuration(v); err == nil {
			return d
		}
	}
	return def
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}
