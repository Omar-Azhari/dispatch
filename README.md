# Dispatch

[![ci](https://github.com/Omar-Azhari/dispatch/actions/workflows/ci.yml/badge.svg)](https://github.com/Omar-Azhari/dispatch/actions/workflows/ci.yml)

Real-time delivery and fleet coordination for a small courier team: a dispatcher console, a driver client that keeps working without signal, and a Go API that keeps both in step.

Everything in this repository is a demo with fictional data. The deliveries, drivers and recipients are synthetic, set around Melbourne. Driver positions come from a simulator unless a driver explicitly chooses device location. Route distances and arrival times are straight-line estimates unless a road router is configured, and the interface labels them as estimates.

![Live board at 1440×900](docs/screenshots/1440x900-board.png)

<p>
  <img src="docs/screenshots/1440x900-routes.png" alt="Route planner comparing the current order with a proposed route" width="69%">
  <img src="docs/screenshots/390x844-driver.png" alt="Driver client on a phone-sized screen" width="28%">
</p>

## What it does

- **Live board.** Shows a map of today's deliveries and drivers, with position freshness, at-risk windows and open conflicts. The map uses OpenFreeMap tiles with attribution. A labelled schematic map is shown if the tiles cannot load.
- **Orders.** Create and edit deliveries with validated coordinates and time windows. Filters and search persist. Each order has a timeline, assignment history and audit trail.
- **Assignment.** Drivers are ranked nearest first, by PostGIS distance from their last fresh position. Assignment is atomic and version-checked, so two dispatchers cannot both win.
- **Route planning.** Nearest neighbour, then 2-opt, then insertion repair, under time-window, service-time and shift-end constraints. Stops that cannot be served are returned with a reason. Each plan is compared with the current order and never described as optimal.
- **Driver client** (`/driver` in the browser, and an Expo app in `mobile/`). Drivers accept work, move it through statuses and record proof photos. While offline, each action is queued on the device with an event id. On reconnect the queue syncs exactly once, however often it is resent. If dispatch changed the order meanwhile, the stale action becomes a conflict for review and is not applied.
- **History.** A daily outcome report with a CSV export, plus the audit log.
- **Realtime.** An authenticated WebSocket with sequence numbers, replay after reconnect and a snapshot fallback. It uses a transactional outbox, Redis fan-out between instances, and backpressure for slow clients.

## Repository layout

| Path | Contents |
| --- | --- |
| `api/` | Go 1.27 API, workers, migrations, seed data, route planner, benchmark commands |
| `web/` | React 19 + TypeScript dashboard and browser driver client (Vite) |
| `mobile/` | Expo (React Native) driver app. Typechecked and unit-tested; not run on a device |
| `docs/` | Architecture, ADRs, threat model, runbook, deployment, demo walkthrough, benchmarks, test results |
| `deploy/`, `docker-compose.yml` | Container build and local stack (not yet tested with Docker) |
| `scripts/` | Windows scripts for the native local stack |

## Quick start (native, Windows)

The development setup runs PostgreSQL 17 + PostGIS 3.7 and Garnet, a Redis-compatible server, from `.devstack/`. Both bind to loopback only. The runbook explains how to set them up.

```powershell
.\scripts\dev-stack.ps1 start
.\scripts\dev-api.ps1 -Build -Seed
```

In a second terminal:

```powershell
cd web; npm ci; npm run dev
```

Open http://127.0.0.1:5173 and sign in with a demo account. The password for every account is `dispatch-demo-2026`. It exists only in the seeded local database.

| Account | Role |
| --- | --- |
| `dispatcher@northside.example` | Dispatcher, Northside Couriers |
| `viewer@northside.example` | Read-only viewer |
| `amira@northside.example`, `ben@northside.example`, `chloe@northside.example` | Drivers (open `/driver`, or use a phone-sized window) |
| `dispatcher@bayside.example` | Dispatcher in a second workspace, used to show tenant isolation |

## Quick start (containers, unverified)

```powershell
copy .env.example .env   # set POSTGRES_PASSWORD
docker compose up --build
docker compose run --rm api seed
```

The image and Compose file have not been tested with Docker yet. See [docs/deployment.md](docs/deployment.md).

## Checks

| Command | Where |
| --- | --- |
| `go vet ./...`, `gofmt -l .`, `go test ./... -count=1 -p 1` (set `DISPATCH_TEST_DATABASE_URL`) | `api/` |
| `go run ./cmd/dispatch-routebench` | `api/`: route comparison on fixtures |
| `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm test`, `npm run build`, `npm audit` | `web/` |
| `npx playwright test` (needs the API running with demo data) | `web/` |
| `npx tsc --noEmit`, `npx eslint .`, `npx jest` | `mobile/` |

[docs/testing.md](docs/testing.md) has the results of the last full local run. The same checks run in GitHub Actions (`.github/workflows/ci.yml`).

## Documentation

- [Architecture](docs/architecture.md): system diagram, data model, realtime protocol, offline sync sequence
- ADRs: [WebSockets over polling](docs/adr/0001-realtime-websockets.md), [heuristic route planning](docs/adr/0002-heuristic-routing.md), [transactional outbox](docs/adr/0003-transactional-outbox.md)
- [Threat model](docs/threat-model.md) · [Runbook](docs/runbook.md) · [Deployment](docs/deployment.md)
- [Privacy, licensing and routing limits](docs/limits.md)
- [Demo walkthrough](docs/demo.md) · [Feature status](docs/feature-status.md) · [Test results](docs/testing.md)
- [Route comparison](docs/benchmarks/route-comparison.md) · [Local API measurement](docs/benchmarks/local-api-run.md)
- OpenAPI: [`api/internal/httpapi/openapi.yaml`](api/internal/httpapi/openapi.yaml)

## Data and attribution

The map tiles come from [OpenFreeMap](https://openfreemap.org), with data © [OpenMapTiles](https://www.openmaptiles.org/) and © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). The attribution is shown on every map. The repository contains no real addresses, people or customer data.
