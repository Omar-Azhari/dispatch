# Runbook

## Native stack (Windows, how this project was developed)

| Component | Location | Address |
| --- | --- | --- |
| PostgreSQL 17.9 + PostGIS 3.7.0 | `.devstack/pgsql` (binaries), `.devstack/pgdata` (cluster) | `127.0.0.1:55432`, user `dispatch`, databases `dispatch` and `dispatch_test` |
| Garnet 2.2 (Redis-compatible, MIT licence) | `.devstack/tools/garnet-server.exe`, needs a .NET runtime (`DOTNET_ROOT`) | `127.0.0.1:56379` |
| API | `.devstack/bin/dispatch-api.exe` | `127.0.0.1:8088` |
| Web dev server | `web/` (Vite) | `127.0.0.1:5173`, proxies `/api`, `/healthz`, `/readyz` |

The local password `dispatch_local_dev` is a development value for a loopback-only cluster. `.devstack/` is git-ignored.

### First-time setup of the database

1. Unpack a PostgreSQL 17 Windows binary zip into `.devstack/pgsql`. Unpack the PostGIS 3.7 bundle for PostgreSQL 17 over it.
2. Create the cluster and users:

   ```powershell
   .\.devstack\pgsql\bin\initdb.exe -D .devstack\pgdata -U postgres -A scram-sha-256 --pwprompt -E UTF8
   .\scripts\dev-stack.ps1 start
   .\.devstack\pgsql\bin\psql.exe -h 127.0.0.1 -p 55432 -U postgres -c "CREATE ROLE dispatch LOGIN PASSWORD 'dispatch_local_dev'"
   .\.devstack\pgsql\bin\psql.exe -h 127.0.0.1 -p 55432 -U postgres -c "CREATE DATABASE dispatch OWNER dispatch"
   .\.devstack\pgsql\bin\psql.exe -h 127.0.0.1 -p 55432 -U postgres -c "CREATE DATABASE dispatch_test OWNER dispatch"
   ```

3. Enable PostGIS in each database (`CREATE EXTENSION postgis;` as `postgres`). The migration also runs `CREATE EXTENSION IF NOT EXISTS postgis`, which needs the role to be allowed to create it.

### Daily use

```powershell
.\scripts\dev-stack.ps1 start          # PostgreSQL + Garnet
.\scripts\dev-api.ps1 -Build           # build and serve the API (migrates on start)
.\scripts\dev-api.ps1 -Seed            # reset demo data, then serve
.\scripts\dev-api.ps1 -NoRedis         # in-memory broker instead of Garnet
.\scripts\dev-stack.ps1 status
```

Then run `npm run dev` in `web/` and open http://127.0.0.1:5173.

## Health

| Endpoint | Meaning |
| --- | --- |
| `GET /healthz` | The process is up. Use it for liveness. |
| `GET /readyz` | 200 when the database answers, migrations are applied and the broker answers. The body includes `outbox_relay_leader`. Use it for readiness. |
| `GET /api/v1/ops` (dispatcher) | Hub clients and drops, relay published/errors/last lag, notification delivered/retried/failed, retention rows deleted, broker name. Also shown on **Settings → System**. |

Every response carries `X-Request-ID`. A well-formed id sent by the caller is kept; otherwise one is generated. The same id is written to the request log and to `audit_log.correlation_id`, so a user-reported error can be traced from the UI (the order audit list shows it) to the log line.

## Logs

Logs are JSON lines on stdout. Fields: `request_id`, `method`, `path`, `status`, `bytes`, `duration_ms`, `user_id`, `role`, `workspace_id`. Bodies, tokens and passwords are never logged. Set `LOG_LEVEL=debug` for more detail.

## Common situations

| Symptom | Check | Action |
| --- | --- | --- |
| Board shows "Reconnecting" or "Stale" | `/readyz`, browser console | Restart the API if it is down. Clients reconnect with backoff and resume from their cursor, or reload a snapshot. |
| Events stop arriving but REST works | `/api/v1/ops` → relay `last_error`, `leader` | With several instances, exactly one should be leader. If Redis is down, `/readyz` fails. Restore Redis; the relay republishes everything still unpublished. |
| Driver shows "n waiting" for a long time | Driver client, **Retry now**; API logs for `/driver/sync` | 401: the session expired, so the driver must sign in again (the queue is kept). 503 or network errors back off up to 60 s. `no_active_shift` means the driver must start a shift. |
| Conflicts pile up | Board → Conflicts tab | Review each conflict: **Keep server state** dismisses it; **Accept driver's …** applies it if still valid. Both are audited. |
| Positions stale | Drivers page, freshness tag | The simulator is stopped, the driver is off shift, or device location is paused because the page is hidden. The staleness limit is set in **Settings → Routing**. |
| Proof upload refused | Response code | 413 too large (`MAX_PROOF_BYTES`), 415 not PNG/JPEG or unreadable, 409 order not yet arrived. |
| Database disk growth | Size of `driver_location_events`, `workspace_events` | Retention runs hourly (`LOCATION_RETENTION`, `EVENT_RETENTION`). Lower them if needed. |

## Demo data

- Reset from **Settings → Demo data → Reset** (dispatcher, `DEMO_MODE=true`), with `POST /api/v1/demo/reset`, or with `dispatch-api seed`.
- Reset restores the 3 drivers, the 8 open stops, a week of synthetic history and a second workspace. Times are relative to now.
- With `DEMO_MODE=false`, seeding and the simulator are refused.

## Backups (deployment)

Use standard PostgreSQL backups (`pg_dump` or the provider's snapshots) plus the object store (the `objects` volume or bucket). Restoring the database without the objects leaves proof rows whose images are missing; the API then returns 404 for those images.
