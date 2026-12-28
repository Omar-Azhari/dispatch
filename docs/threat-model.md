# Threat model

Scope: the Dispatch API, the web dashboard and browser driver client, and the Expo driver app, as built in this repository and run locally. This is a design review. No penetration test, external audit or compliance assessment was performed.

## Assets

- Order and delivery data: drop-off labels and coordinates, windows, notes, recipient placeholders. Synthetic in the demo, but treated as personal data in the design.
- Driver location history and live position.
- Proof-of-delivery images.
- Sessions and credentials.
- The integrity of order state: who holds a delivery, and whether it was delivered.
- The audit trail.

## Actors

| Actor | Trust |
| --- | --- |
| Dispatcher | Full read/write within their own workspace |
| Viewer | Read-only within their own workspace |
| Driver | Their own shifts, assigned orders, proofs and location only |
| Anonymous internet user | None |
| A user of another workspace | None in this workspace |
| Someone holding a stolen device | The device's session until it is revoked or expires |

## Trust boundaries

1. Browser or app to API, over HTTP and WebSocket.
2. API to PostgreSQL, Redis and the object store, on a private network in deployment.
3. API to the optional OSRM server.
4. Browser to the OpenFreeMap tile host (public, no credentials sent).

## Threats and mitigations

| # | Threat (STRIDE) | Mitigation in this codebase | Verified by |
| --- | --- | --- | --- |
| 1 | Spoofing: password guessing | bcrypt hashes. Login is rate-limited per IP (burst 10, then one attempt per 6 s). Errors and timing are uniform for unknown users (a dummy hash comparison). | `TestLoginFailuresAreUniform` |
| 2 | Spoofing: session theft through script | Session token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` when `COOKIE_SECURE=true`). CSP `script-src 'self'`. No token in `localStorage`. | Code review; CSP header checked on the built app |
| 3 | Spoofing: cross-site request forgery | State-changing cookie requests need `X-CSRF-Token`, which must equal the session's CSRF token, and an allowed `Origin`. Bearer requests are not CSRF-prone. | `TestCSRFAndOrigin` |
| 4 | Spoofing: cross-site WebSocket hijacking | The upgrade checks `Origin` against `ALLOWED_ORIGINS` for cookie sessions and refuses anonymous upgrades with 401. | `TestRealtimeAuthAndScope` |
| 5 | Tampering: a driver claims another driver's order or invents a position | `driver_id` always comes from the session, never from the request. Sync and proof uploads check the assignment. Location fixes need an active shift with consent. | `TestRoleAndDriverScope`, `TestProofUploadLimits` |
| 6 | Tampering: lost updates between dispatchers | Writes carry `expected_version`; a compare-and-set update returns `409 version_conflict`. | `TestConcurrentAssignment` |
| 7 | Tampering: replayed or reordered driver events | Idempotency by `client_event_id` (scoped to the owning driver). The position projection only moves forward in time. Stale actions after reassignment become conflicts and are not applied. | `TestDriverFlowAndDuplicateSync`, `TestOfflineActionAfterReassignmentIsConflict`, `TestLocationOrderingAndDuplicates` |
| 8 | Repudiation | Append-only `audit_log` with actor, role, before/after and request correlation id for every write. Includes logins, conflicts, settings and simulator start/stop. | Integration tests assert audit rows for conflicts |
| 9 | Information disclosure: cross-tenant reads | Every query is scoped by the session's workspace. Ids from another workspace return 404, not 403. Realtime events are filtered by workspace. | `TestCrossTenantIsolation`, `TestRealtimeAuthAndScope` |
| 10 | Information disclosure: drivers learning about other drivers | Driver endpoints return a reduced `DriverOrder`. Realtime order events for drivers are reduced to id, reference, status, version and `assigned_to_you`. | `TestDriverEventsDoNotRevealOtherDrivers` |
| 11 | Information disclosure: proof images | Stored under random keys outside any web root. Served only through an authorised endpoint, with `Cache-Control: private, no-store` and `CSP: sandbox`. Type is sniffed (PNG/JPEG only) and size-limited. EXIF/XMP/text metadata (which can include GPS) is stripped before storage. | `TestProofUploadLimits`, `imagemeta` tests |
| 12 | Information disclosure: secrets in the frontend or logs | The frontend has no secrets; the basemap needs no key. Request logs record method, path, status, ids and duration, but not bodies, tokens or passwords. The repository contains only local-development placeholder credentials. | Code review |
| 13 | Denial of service: floods and oversized input | Per-session API rate limit (30 req/s, burst 120) and a per-driver location limit (4 req/s, burst 40). Bounded JSON bodies, sync batches ≤100, location batches ≤50. Simulator bounds (speed 1–20×, interval 1–10 s, at most 30 min). Retention for locations and events. | Unit and integration tests for bounds |
| 14 | Denial of service: slow WebSocket consumers | A 256-message buffer per client. Location fixes are dropped first; slow consumers are closed with 4008 and resume from their cursor. | `TestSlowConsumerIsDisconnectedNotBlocked` |
| 15 | Elevation of privilege: role bypass | Role checks are middleware on the route groups. Viewers have no write routes, and drivers have no dashboard routes. The UI hides controls, but the server decides. | `TestRoleAndDriverScope`, Playwright `access.spec.ts` |

## Residual risks and gaps

- **No MFA, password reset or account management UI.** The demo seeds accounts. A real deployment needs an identity provider or these flows.
- **Rate limits are per process and in memory.** With several instances, each instance enforces its own bucket. A shared limiter (for example in Redis) is needed for strict limits.
- **Bearer sessions on devices are revocable only server-side.** There is no remote-wipe flow. A stolen unlocked phone keeps access until the session expires (`SESSION_TTL`, default 12 h) or is revoked.
- **The offline queue is not encrypted beyond the platform's storage.** It lives in IndexedDB in the browser and SQLite in the app.
- **`base_version` in sync events is not enforced.** Conflict detection relies on assignment history and server status. This covers reassignment and cancellation, but not concurrent edits to other fields.
- **Third parties.** OpenFreeMap sees tile requests (map area and IP address) from dashboard users. A self-hosted tile server removes this.
- **Supply chain.** Dependencies are pinned with lockfiles. `npm audit` reports 0 issues for `web/` and 24 for the Expo template tooling in `mobile/` (not fixed, because forced upgrades break the SDK pins). `govulncheck` reports no vulnerabilities for `api/`. Container images are not pinned by digest yet.
- **Not tested:** TLS termination, the reverse proxy configuration, container hardening and the CI workflow, none of which were run here.
