package realtime

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/redis/go-redis/v9"
)

const redisChannel = "dispatch:events:v1"

// RedisBroker publishes events on one Redis pub/sub channel. Pub/sub is fire-and-forget: a
// subscriber that is disconnected misses messages, which is why durable events are also kept in
// the Postgres outbox and replayed by sequence number on reconnect.
type RedisBroker struct {
	client *redis.Client
	log    *slog.Logger
}

func NewRedisBroker(url string, log *slog.Logger) (*RedisBroker, error) {
	opt, err := redis.ParseURL(url)
	if err != nil {
		return nil, fmt.Errorf("parse REDIS_URL: %w", err)
	}
	opt.DialTimeout = 3 * time.Second
	opt.ReadTimeout = 3 * time.Second
	opt.WriteTimeout = 3 * time.Second
	opt.Protocol = 2 // RESP2 keeps compatibility with Redis-protocol servers such as Garnet
	opt.DisableIdentity = true
	return &RedisBroker{client: redis.NewClient(opt), log: log}, nil
}

func (r *RedisBroker) Name() string { return "redis" }

func (r *RedisBroker) Client() *redis.Client { return r.client }

func (r *RedisBroker) Ping(ctx context.Context) error { return r.client.Ping(ctx).Err() }

func (r *RedisBroker) Close() error { return r.client.Close() }

func (r *RedisBroker) Publish(ctx context.Context, e Event) error {
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	return r.client.Publish(ctx, redisChannel, b).Err()
}

func (r *RedisBroker) Subscribe(ctx context.Context, handle func(Event)) error {
	sub := r.client.Subscribe(ctx, redisChannel)
	defer sub.Close()
	// go-redis re-establishes the subscription after network errors on its own.
	ch := sub.Channel(redis.WithChannelSize(1024))
	for {
		select {
		case <-ctx.Done():
			return nil
		case msg, ok := <-ch:
			if !ok {
				return fmt.Errorf("redis subscription closed")
			}
			var e Event
			if err := json.Unmarshal([]byte(msg.Payload), &e); err != nil {
				r.log.Warn("discarding malformed broker message", "err", err)
				continue
			}
			handle(e)
		}
	}
}
