# Testing

How to run the checks, and the results of the last full local run (28 December 2026, Windows 11, Go 1.27.5, Node 24.18, PostgreSQL 17.9 + PostGIS 3.7, Garnet as the Redis server).

## API (`api/`)

```powershell
gofmt -l .
go vet ./...
$env:DISPATCH_TEST_DATABASE_URL = "postgres://dispatch:dispatch_local_dev@127.0.0.1:55432/dispatch_test?sslmode=disable"
go test ./... -count=1 -p 1
go run golang.org/x/vuln/cmd/govulncheck@v1.11.0 ./...
```

- `gofmt` and `go vet`: clean.
- `go test`: 49 tests passed, 0 failed. The integration tests in `internal/httpapi` run against a real PostgreSQL + PostGIS database. They cover tenant isolation, role and driver scope, CSRF and Origin checks, coordinate and window validation, concurrent assignment, duplicate and out-of-order events, offline sync and conflicts, realtime auth and replay, proof upload limits and metadata stripping, the simulator bounds and reports. The routing package compares the heuristic with an exact search on small fixtures.
- `govulncheck`: no vulnerabilities found.

`go run ./cmd/dispatch-routebench` regenerates [route-comparison.md](benchmarks/route-comparison.md). `go run ./cmd/dispatch-bench -out ../docs/benchmarks/local-api-run.md` measures a running local API ([local-api-run.md](benchmarks/local-api-run.md)).

## Web (`web/`)

```powershell
npm ci
npm run typecheck; npm run lint; npm run format:check
npm test
npm run build
npm audit
npx playwright test
```

- Typecheck, ESLint and Prettier: clean.
- Vitest: 15 tests passed (offline queue behaviour, Melbourne time handling across DST).
- Build: succeeded. `npm audit`: 0 vulnerabilities.
- Playwright: 11 tests passed, 5 skipped (the screenshot specs, which run only with `SCREENSHOTS=1`). The suite needs the API running with demo data. It covers the whole demo flow in [demo.md](demo.md), viewer and driver permissions, a failed load with retry, the schematic map fallback and keyboard use. axe-core checks seven screens along the way (order detail, live board, routes, two driver screens, audit and report) and finds no serious or critical violations.

`SCREENSHOTS=1 npx playwright test screens` regenerates `docs/screenshots/` at 1440×900, 1280×800, 1024×768 and 390×844.

## Expo driver app (`mobile/`)

```powershell
npm ci
npx tsc --noEmit
npx eslint .
npx jest
```

- Typecheck and ESLint: clean.
- Jest: 62 tests passed across 6 suites (sync engine, realtime client, optimistic overlay, permission fallback, connection banner, image and time helpers).
- The app has not been run on a device or emulator. See [mobile/README.md](../mobile/README.md) for what that leaves untested.

## Continuous integration

`.github/workflows/ci.yml` runs the same checks on Ubuntu for every push and pull request: the API job (format, vet, govulncheck, tests against a PostGIS service container, route comparison, build), the web job, the mobile job, and an end-to-end job that builds and seeds the API, runs it against PostgreSQL + PostGIS and Redis containers, and runs the Playwright suite.

## Not covered

- The Docker image and Compose stack have not been run.
- Device GPS, the camera and on-device storage in the Expo app.
- The OSRM road-routing path against a real OSRM server (it is tested against a fake one).
- Screen readers, penetration testing and load testing beyond the single local measurement.
