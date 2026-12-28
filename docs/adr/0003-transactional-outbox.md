# ADR 0003: Transactional outbox for realtime events

Status: accepted, 2026-12-24

## Context

Every durable change (an order created, assigned or delivered, a conflict opened) must reach connected clients exactly in commit order. A crash between "commit to PostgreSQL" and "publish to Redis" must not lose events, and an event must not be published for a transaction that rolled back.

## Decision

Write the event to `workspace_events` in the same transaction as the change. A per-workspace advisory lock is taken inside the transaction, so sequence numbers are assigned in commit order within a workspace. A relay worker on the instance that holds a PostgreSQL advisory lock (the leader) reads unpublished rows in `seq` order, publishes them to the broker, and marks them published. `LISTEN/NOTIFY` wakes the relay; a timer covers missed notifications.

Retention deletes published rows older than `EVENT_RETENTION`. It records the highest removed `seq` per workspace in `workspace_event_watermarks`, so a client resuming from before that point is told to resync instead of silently missing events.

## Consequences

- Events survive crashes and are never published for rolled-back work. Delivery is at least once, so clients deduplicate by `seq`.
- The relay adds a small hop. The local measurement in [local-api-run.md](../benchmarks/local-api-run.md) shows the commit-to-socket time on one machine.
- `seq` comes from one global sequence, so gaps in a workspace's numbers are normal. Replay decisions use the watermark, not `min(seq)`.
