# ADR 0001: WebSockets with sequence numbers instead of polling

Status: accepted, 2026-12-24

## Context

The dispatcher needs to see driver movement, status changes and offline conflicts within seconds. Drivers need assignments pushed to them. Delivery events must never be applied twice or out of order, even after a laptop sleeps or a phone changes network. The demo also runs a simulator that sends deliberately duplicated and out-of-order location fixes.

Options considered:

1. **Short polling** of `/board` every few seconds. Simple and cache-friendly. But it costs a full snapshot per client per interval, shows changes up to one interval late, and cannot tell a client what it missed.
2. **Server-Sent Events.** One-way, auto-reconnects, works through most proxies. Browsers cannot set an `Authorization` header on `EventSource`, which the native app needs. A second channel would still be required for pings.
3. **WebSocket with an application protocol.** Bidirectional, header auth for native clients, cookie plus Origin check for browsers. Needs its own reconnect, resume and backpressure.

## Decision

Use one authenticated WebSocket per client, carrying events with a monotonically increasing `seq` taken from the transactional outbox ([ADR 0003](0003-transactional-outbox.md)).

- The client sends `hello{since}`. The server answers `replayed` (events after `since` follow in order) or `resync_required` (the client reloads its snapshot). Snapshots return `head_seq` from the same repeatable-read transaction, so snapshot plus events is gap-free.
- Clients drop any `seq` at or below the last one applied, which makes delivery idempotent.
- Location fixes are marked ephemeral. They are dropped under backpressure instead of blocking durable events. A client that cannot keep up with durable events is disconnected with code 4008 and resumes from its cursor.
- Polling stays as the fallback. When the socket is down, the UI marks data as stale, refetches snapshots on reconnect, and keeps working from REST.

## Consequences

- More moving parts than polling: hub, scoping, ping/pong, replay limits, retention watermark. They are covered by integration tests: auth and scope, replay after disconnect, the watermark, driver payload reduction.
- Horizontal scaling needs a broker (Redis pub/sub) and a single outbox publisher (advisory-lock leader).
- Proxies must allow WebSocket upgrades. Deployment docs note this.
