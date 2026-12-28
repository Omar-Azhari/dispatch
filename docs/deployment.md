# Deployment guide

This project has not been deployed, and `deploy/Dockerfile` and `docker-compose.yml` have not been run yet. The steps below describe the intended setup. Treat them as a starting point to verify, not a tested procedure.

What was verified locally:

- The API binary serves the built web app (`WEB_DIST_DIR=web/dist`) with the CSP header. The map, realtime connection and login worked through it, with no console errors.
- Migrations run on start.
- `dispatch-api healthcheck` exits 0 against a running server and non-zero when nothing listens.

## Shape

```
            HTTPS (TLS at the proxy)
 browser ───────────────► reverse proxy ──► dispatch-api × N ──► PostgreSQL 17 + PostGIS
 driver app                (WebSocket                       ├──► Redis 7 (pub/sub, presence)
                            upgrade on)                     └──► object store (volume or bucket)
```

- **Scaling.** The API is stateless apart from the object store. Run two or more instances behind the proxy. The outbox relay elects one leader through a PostgreSQL advisory lock. Every instance needs `REDIS_URL`, so events reach sockets on all instances.
- **WebSockets.** The proxy must pass `Upgrade` and `Connection` headers for `/api/v1/realtime` and allow idle connections of at least 60 s (the server pings every 20 s). Sticky sessions are not required.
- **Object storage.** The adapter is the local filesystem (`STORAGE_DIR`). With several instances, mount a shared volume, or add an S3-compatible adapter behind the `storage.Store` interface; that adapter is not written yet.

## Configuration

| Variable | Default | Production value |
| --- | --- | --- |
| `DATABASE_URL` | local dev URL | Managed PostgreSQL 17 with PostGIS; `sslmode=require` or stricter |
| `REDIS_URL` | empty (in-memory) | Required with more than one instance |
| `DISPATCH_ADDR` | `127.0.0.1:8088` | `0.0.0.0:8088` inside a container |
| `ALLOWED_ORIGINS` | local origins | The public dashboard origin only |
| `COOKIE_SECURE` | `false` | `true` (HTTPS only) |
| `DEMO_MODE` | `true` | `false`: disables seeding, the simulator, demo reset and the demo account list on the login page |
| `SESSION_TTL` | `12h` | Per policy |
| `MAX_PROOF_BYTES` | 2 MiB | At most 2 MiB (database limit) |
| `LOGIN_BURST` | 10 | Sign-in attempts allowed at once per IP and per email, refilling at one every 6 s. The CI end-to-end job raises it because the whole suite signs in from one address |
| `STORAGE_DIR` | `./data/objects` | A persistent volume |
| `WEB_DIST_DIR` | empty | `/app/web` in the image |
| `OSRM_URL`, `OSRM_TIMEOUT` | empty, `3s` | Only an OSRM server you run or are licensed to use |
| `LOCATION_RETENTION`, `EVENT_RETENTION` | `168h`, `48h` | Per privacy policy |
| `LOG_LEVEL` | `info` | `info` |

Secrets (`DATABASE_URL`, `REDIS_URL` passwords) belong in the platform's secret store, never in the image or the repository. The frontend needs no secrets.

## Steps (intended)

1. Build the image: `docker build -f deploy/Dockerfile -t dispatch:<git-sha> .` Pin base images by digest before relying on it.
2. Provision PostgreSQL with the `postgis`, `citext` and `pg_trgm` extensions available. The first migration creates them.
3. Run migrations once: `docker run --rm -e DATABASE_URL=... dispatch:<sha> migrate`. The server also migrates on start, under an advisory lock.
4. Start N instances with the configuration above. Use `/healthz` for liveness and `/readyz` for readiness.
5. Put the proxy in front with TLS, HSTS and WebSocket upgrades enabled.
6. For a demo deployment only: set `DEMO_MODE=true` and run `seed`. Never seed a database holding real data. The command refuses when `DEMO_MODE=false`.

## Before any public deployment

- Get explicit permission from the project owner. This repository makes no deployment on its own.
- Replace the demo accounts. There is no sign-up or password-reset flow (see the [threat model](threat-model.md)).
- Review the tile provider's terms for your traffic, or self-host tiles.
- Decide retention periods for location history and proofs, and publish a privacy notice for drivers.
- Run the CI workflow on the real repository, and pin the GitHub Actions to commit SHAs.
