package realtime

import (
	"context"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Presence records which driver apps currently hold an open socket, across instances.
type Presence interface {
	Touch(ctx context.Context, workspaceID, driverID string, ttl time.Duration) error
	Online(ctx context.Context, workspaceID string, driverIDs []string) (map[string]bool, error)
}

type MemoryPresence struct {
	mu   sync.Mutex
	seen map[string]time.Time
}

func NewMemoryPresence() *MemoryPresence { return &MemoryPresence{seen: map[string]time.Time{}} }

func (m *MemoryPresence) Touch(_ context.Context, ws, driver string, ttl time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.seen[ws+":"+driver] = time.Now().Add(ttl)
	return nil
}

func (m *MemoryPresence) Online(_ context.Context, ws string, ids []string) (map[string]bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := map[string]bool{}
	now := time.Now()
	for _, id := range ids {
		if exp, ok := m.seen[ws+":"+id]; ok && exp.After(now) {
			out[id] = true
		}
	}
	return out, nil
}

// RedisPresence stores one expiring key per connected driver.
type RedisPresence struct{ Client *redis.Client }

func (r RedisPresence) key(ws, driver string) string { return "dispatch:presence:" + ws + ":" + driver }

func (r RedisPresence) Touch(ctx context.Context, ws, driver string, ttl time.Duration) error {
	return r.Client.Set(ctx, r.key(ws, driver), time.Now().UTC().Format(time.RFC3339), ttl).Err()
}

func (r RedisPresence) Online(ctx context.Context, ws string, ids []string) (map[string]bool, error) {
	out := map[string]bool{}
	if len(ids) == 0 {
		return out, nil
	}
	keys := make([]string, len(ids))
	for i, id := range ids {
		keys[i] = r.key(ws, id)
	}
	vals, err := r.Client.MGet(ctx, keys...).Result()
	if err != nil {
		return out, err
	}
	for i, v := range vals {
		if v != nil {
			out[ids[i]] = true
		}
	}
	return out, nil
}
