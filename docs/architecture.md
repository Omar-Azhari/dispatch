# Architecture

## System

```mermaid
flowchart LR
  subgraph Clients
    W[Web dashboard<br/>React + TanStack Query]
    D[Browser driver client<br/>IndexedDB outbox]
    M[Expo driver app<br/>SQLite outbox]
  end
  subgraph API["dispatch-api (one Go process; N instances possible)"]
    H[httpapi<br/>auth · CSRF · rate limits · request ids]
    S[app services<br/>orders · assign · sync · routes · reports]
    R[routing<br/>NN → 2-opt → repair]
    HUB[realtime hub<br/>per-client scope + send buffer]
    WK[workers<br/>outbox relay · notifications · retention · simulator]
  end
  PG[(PostgreSQL 17 + PostGIS)]
  RD[(Redis: pub/sub, presence)]
  OBJ[(Object storage adapter<br/>local filesystem)]
  OSRM[[OSRM, optional]]

  W -- REST + WebSocket --> H
  D -- REST sync batches + WebSocket --> H
  M -- REST sync batches + WebSocket --> H
  H --> S --> PG
  S --> R -. road matrix, if configured .-> OSRM
  S --> OBJ
  WK -- leader relay reads outbox --> PG
  WK -- publish --> RD -- subscribe --> HUB --> H
```

- **One deployable.** The Go binary serves the REST API, the WebSocket endpoint and, in production, the built web assets. The workers run in the same process.
- **Leader election.** The outbox relay takes a PostgreSQL advisory lock, so with several instances exactly one publishes. Every instance subscribes to Redis and fans events out to its own sockets.
- **Single-process mode.** Without `REDIS_URL` the API uses an in-memory broker and presence.
- **Server-side geography.** Distances for candidate ranking use PostGIS `geography` (`ST_Distance`, spheroid metres).
- **Route estimates.** Route planning uses a straight-line estimate: great-circle distance × detour factor at an assumed speed, both workspace settings. If `OSRM_URL` is set it asks OSRM for a road matrix. If that fails, it falls back to the estimate and says so in the plan.

## Data model (main tables)

| Table | Purpose |
| --- | --- |
| `workspaces`, `users`, `memberships`, `sessions` | Tenancy, roles (`dispatcher`, `viewer`, `driver`) per workspace, server-side sessions (only the SHA-256 of the token is stored) |
| `drivers`, `vehicles`, `shifts`, `zones` | Driver profiles and vehicles; planned and active shifts with the location mode and consent time; delivery zones drawn on the map |
| `orders` | Deliveries: drop-off `geography(Point)`, window, service time, status, `version` for optimistic concurrency |
| `delivery_events`, `assignments` | Status timeline (with `source` and recorded vs occurred time) and assignment history |
| `workspace_events` | Transactional outbox. Global `seq`, per-workspace audience (dispatch only, or named drivers) |
| `workspace_event_watermarks` | Highest `seq` removed by retention per workspace, used to decide replay vs resync |
| `sync_results`, `sync_attempts` | Idempotency: one row per `client_event_id` with the stored outcome; one row per sync request for the driver's sync log |
| `sync_conflicts` | Stale or invalid driver actions awaiting review; resolved by dismiss or apply |
| `driver_location_events`, `driver_positions` | Raw fixes (retention-limited) and a projection that only moves forward in time |
| `route_plans` | Saved sequences (`active` or `superseded`), with metrics and assumptions |
| `proof_attachments` | Metadata for photos and signatures; bytes live in the object store under a private key |
| `notifications`, `audit_log` | Simulated push with bounded retries; append-only audit with correlation ids |

All timestamps are `timestamptz` in UTC. Displayed times use the workspace zone (`Australia/Melbourne` in the demo) and handle the DST changes.

## Order state machine

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> assigned: assign (dispatcher)
  assigned --> pending: unassign
  assigned --> assigned: reassign
  en_route --> assigned: reassign (reason required)
  assigned --> en_route: driver
  en_route --> arrived: driver
  en_route --> failed: driver (reason)
  arrived --> delivered: driver (confirmation)
  arrived --> failed: driver (reason)
  failed --> pending: requeue (new attempt)
  pending --> cancelled
  assigned --> cancelled
  en_route --> cancelled
  arrived --> cancelled
  delivered --> [*]
  cancelled --> [*]
```

- Dispatcher writes carry `expected_version`. Each update is a single compare-and-set statement, so two concurrent assignments cannot both succeed.
- Driver transitions carry a client-generated `client_event_id`, unique per workspace. A replay returns the stored result. A transition is a conflict when the order is no longer assigned to that driver, was cancelled, or the move is invalid from the server state. Conflicts are stored, shown to both sides and never applied.
- Location fixes need an active shift with recorded consent (simulated or device mode). The driver id always comes from the session, never from the payload.
- Timestamps are stored as UTC `timestamptz`. The demo workspace displays `Australia/Melbourne`, including the DST changes.

## Realtime protocol

1. The client opens `GET /api/v1/realtime`. Browsers authenticate with the session cookie plus an allowed `Origin`; native clients send `Authorization: Bearer`. Anonymous or cross-origin upgrades are refused before a socket exists.
2. The client sends `{"type":"hello","since":<seq|null>}`.
3. The server answers `welcome` with `resume`:
   - `fresh`: no cursor was sent; take a snapshot, then apply events after `head_seq`.
   - `replayed`: every event after `since` follows, in order, filtered to what this client may see.
   - `resync_required`: the gap cannot be served. The cursor is from another database, older than the retention watermark, or more than 1000 events behind. The client reloads its snapshot.
4. Each event carries `seq`. Clients ignore any `seq` at or below the last one applied, so duplicates and reordering after a reconnect are harmless.
5. Scope: dispatchers and viewers receive their workspace's events. Drivers receive only events addressed to them. Order payloads for drivers are reduced to id, reference, status, version and `assigned_to_you`.
6. Backpressure: each socket has a 256-message buffer. Location fixes are ephemeral and are dropped when the buffer is full. If a durable event cannot be queued, the socket is closed with code 4008 and the client resumes from its cursor.

## Offline sync sequence

```mermaid
sequenceDiagram
  participant Dr as Driver client
  participant Q as Device outbox (IndexedDB / SQLite)
  participant API as dispatch-api
  participant DB as PostgreSQL
  participant Disp as Dispatcher

  Dr->>Q: tap "Mark delivered" (no signal)
  Q->>Q: store intent {client_event_id, order_id, to_status, occurred_at}
  Note over Dr,Q: UI shows the new status as "Waiting to sync"
  Disp->>API: reassign order to another driver (expected_version)
  API->>DB: compare-and-set, audit, outbox row
  Dr->>Q: signal returns (online event / welcome)
  Q->>API: POST /driver/sync {device_id, events[≤100]}
  API->>DB: per event: lookup sync_results by client_event_id
  alt first time, order still mine, valid transition
    API->>DB: apply transition + order_event + outbox + sync_results (one transaction)
    API-->>Q: applied (order)
  else order reassigned or cancelled, or invalid from server state
    API->>DB: sync_conflicts + sync_results + audit
    API-->>Q: conflict (reason)
    API-->>Disp: conflict.opened event
  else no active shift / transient error
    API-->>Q: retry (later events for the same order also retry: blocked_by_earlier_event)
  end
  Q->>API: same batch again (lost response, or demo resend)
  API-->>Q: duplicate + original_outcome (nothing re-applied)
  Disp->>API: resolve conflict (dismiss, or apply driver action if still valid)
```

The client keeps applied results until the next snapshot. This stops a stop falling back to its old status between a successful sync and the next `/driver/today` fetch. Conflicts stay on the device until the driver dismisses or acknowledges them. Retries back off exponentially with jitter, from 1 s up to 60 s.

## Route planning

1. **Precheck.** Each stop is tested alone from the start point. If the window closes before the stop can be reached, the stop is returned as `window_unreachable`.
2. **Nearest neighbour.** Choose the next stop by earliest feasible arrival, with distance as a tie-break.
3. **2-opt.** Keep a swap only if the whole sequence stays feasible and the distance drops.
4. **Insertion repair.** Try each unserved stop at every position, and keep the cheapest feasible insertion. Stops still unserved are returned as `infeasible_in_sequence`.
5. **Small sets.** For 8 stops or fewer, an exact enumeration runs as a reference. A stop the optimum also leaves out is labelled `not_served_by_optimum`.

The response names the estimate source and the assumptions: speed, detour factor, service rule, shift end and open route. It also includes the baseline (the current order) for comparison. See [ADR 0002](adr/0002-heuristic-routing.md) and [the fixture comparison](benchmarks/route-comparison.md).
