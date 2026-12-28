# Dispatch Driver (Expo)

The driver app for Dispatch. A driver signs in, starts a shift after an explicit location-consent step, works through the day's stops, records each step (en route, arrived, delivered, failed) and can attach a proof photo. Every action is written to an on-device queue first and synced to the Dispatch API when there is a connection, so the app keeps working with poor or no coverage.

The app talks to the Go API in `../api` (REST under `/api/v1`, WebSocket at `/api/v1/realtime`). All accounts and data it shows come from the API's synthetic demo seed.

## Stack

- Expo SDK 58 (`expo` 58.1.5), React Native 0.88, React 19.3, TypeScript 6.0. All versions are pinned exactly in `package.json`, and `package-lock.json` is part of the project.
- `expo-sqlite` for the offline queue and small cached state, `expo-secure-store` for the session token, `expo-location` (foreground only), `expo-image-picker` and `expo-file-system` for proof photos, `expo-network` for connectivity, `expo-crypto` for random identifiers.
- No navigation library: the four screens use a small in-app stack (`App.tsx`), which keeps the native surface small enough for Expo Go.

## Running it

```sh
npm ci
npm start            # Metro + Expo dev server; press "a" for an Android emulator
```

1. Start the API first (see `../api` and `../scripts/dev-api.ps1`). By default it listens on port 8088.
2. On the sign-in screen, set the server address:
   - Android emulator: `http://10.0.2.2:8088` (the default; 10.0.2.2 is the emulator's alias for the host machine's localhost).
   - iOS simulator: `http://127.0.0.1:8088`.
   - Physical phone: `http://<your computer's LAN IP>:8088`, with the API bound to that interface and the firewall open.
3. Tap **Check server** to confirm the address. In demo mode the API lists its synthetic driver accounts (`amira@`, `ben@`, `chloe@northside.example`), which you can tap to fill the email field. The demo password is the seed value in `../api/internal/seed/seed.go`.

Plain `http://` works in Expo Go and in debug development builds. A release Android build blocks cleartext HTTP by default, so a release build must point at an HTTPS API (or explicitly enable cleartext for a test host with `expo-build-properties`).

### Scripts

| Command | What it does |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit` over the app, platform code and tests |
| `npm test` | Jest (`jest-expo` preset) unit tests for the pure core |
| `npm run lint` | ESLint with `eslint-config-expo` (flat config) |
| `npm run export:android` | `expo export --platform android` into `dist/` (bundle-level smoke check) |
| `npm run check:live` | Runs the real sync engine against a running API: one intent is applied, then replayed and answered as `duplicate` |
| `npm run check:live-realtime` | Connects the real realtime client to a running API: `hello`/`welcome`, ping/pong, resume and `resync_required` |

`check:live` changes server data: it moves one order (default `NS-1006`, driver `ben@northside.example`) one step forward, for example `assigned` to `en_route`. It never resets or reseeds anything. Override the defaults with `DISPATCH_API`, `DISPATCH_EMAIL`, `DISPATCH_PASSWORD` and `DISPATCH_ORDER_REF`.

## Code layout

```
App.tsx                    root, safe area, tiny stack navigator
src/core/                  pure TypeScript, no React Native imports; everything here is unit tested
  syncEngine.ts            offline intent queue: ordering, outcomes, backoff, acknowledgement
  queue.ts                 queue item model and the QueueStorage port (+ in-memory implementation)
  httpTransport.ts         SyncTransport over the REST API (sync batches, multipart proof upload, ack)
  apiClient.ts             fetch wrapper, error envelope parsing, ApiError / NetworkError
  realtime.ts              WebSocket client: hello/since cursor, welcome handling, ping, reconnect
  overlay.ts               optimistic display state, next stop, review list
  locationMode.ts          permission outcome -> location mode decision (denied -> simulated)
  locationUplink.ts        bounded location sender (at most one fix per 5 s)
  simulate.ts              simulated driving: interpolation toward the next stop, rate gate
  connection.ts            connection banner text (online / offline / syncing N pending / data age)
  transitions.ts           mirror of the server's driver state machine, labels, failure reasons
  image.ts, ids.ts, backoff.ts, time.ts, types.ts
src/platform/              Expo-specific adapters: SQLite storage, secure store, location, proof files
src/state/controller.ts    lifecycle owner: session, engine + timer, realtime, location loop, cache
src/ui/                    theme, components, connection banner, screens
scripts/                   live checks against a running API (compiled with tsconfig.live.json)
```

The core never imports React Native or Expo modules. The sync engine receives its storage (`QueueStorage`), network (`SyncTransport`), clock, random source and id generator through its constructor, which is what lets Jest exercise it end to end without a device and lets `scripts/liveSyncCheck.ts` run the same code under Node against the real API.

## How the offline queue works

**Capturing an intent.** When the driver taps an action, the app creates a queue item immediately, before any network call. The item carries a `client_event_id` (`ev_` plus 22 random URL-safe characters, matching the server's `^[A-Za-z0-9_-]{8,64}$`), `occurred_at` set to the moment of the tap, the target status, an optional failure reason and note, and the order version the driver saw. Failure input is validated with the same rules as the server (reason from the closed list, a note when the reason is "other", at most 500 characters). Items are stored in SQLite (`queue_items`, ordered by an autoincrement `seq`) and scoped to the signed-in user.

**Optimistic display.** The stop list and stop detail show the server snapshot with pending intents applied on top, in queue order, using a mirror of the server's transition table. Such stops are labelled "not synced". When nothing is pending, the actions offered are exactly the server's `next_statuses`. Conflicted or rejected intents are never applied to the display: the server's state is what the driver sees.

**Sending.** The engine sends items in queue order to `POST /api/v1/driver/sync` with a stable `device_id` (generated once per install and kept in SQLite) and `source: "driver_app"`. Within one order, only the oldest unsettled item is ever in flight; later intents for that order wait until it has been applied. Items for different orders are batched together (at most 100, the server's limit). A proof upload is a queue item too, so it is sent only after the transition that put the order into `arrived` has been applied.

This per-order rule matters because the server keeps processing a batch after an event comes back as `retry`. If `en_route` and `arrived` for the same order were sent together while the shift was inactive, `en_route` would get `retry` and `arrived` would be judged against the unchanged `assigned` state and stored as a permanent `invalid_transition` conflict.

**Outcomes.**

- `applied`: the item is removed and the returned order replaces the cached one.
- `duplicate`: the server already has this `client_event_id` (for example the response to an earlier attempt was lost). The item is removed. If the replayed result carries a stored conflict or error, it is handled as that conflict or rejection instead, so a review item is never lost on replay.
- `conflict`: the item stays on the device as **needs review**, with the server's message and status. It is not resent and the server state is not overwritten. The driver can add a note and acknowledge it, which calls `POST /api/v1/driver/conflicts/{id}/ack` and then removes the item. If that call fails, the item stays. Dispatchers resolve conflicts on the dashboard. Open conflicts the server reports for this driver but that have no local item (for example from another device) are listed too and can be acknowledged the same way.
- `rejected`: the item stays with the server's error until the driver dismisses it. Nothing was changed on the server.
- `retry` (for example `no_active_shift`): the item stays pending and is retried with exponential backoff and jitter. The delay for attempt n is drawn from [d/2, d] with d = min(5 min, 2 s × 2^(n-1)).

A request that gets no response, or an HTTP 408, 425, 429 or 5xx (or 403), stops the pass and backs off the whole engine with the same policy (honouring `Retry-After`). Every item stays pending. A 401 pauses syncing until the driver signs in again and nothing is dropped. Any other 4xx for the whole request marks that batch as rejected. A scheduler wakes the engine at the earliest retry time, and also after every tap, when the network comes back and when the app returns to the foreground.

**Proof photos.** The camera or library result is checked on the device the same way the server checks it: the type is sniffed from the file's bytes (PNG or JPEG only) and the size must not exceed the server's `max_proof_bytes` (2 MiB by default, read from `/api/v1/meta`). The file is then copied into the app's document directory, so it survives cache clean-up, and queued. The upload is multipart (`file`, `kind=photo`, `client_event_id`) and idempotent by `client_event_id`: 201 and 200 (replay) both count as success. The local copy is deleted after a successful upload.

## Realtime and freshness

The app opens `GET /api/v1/realtime` with the bearer token in the `Authorization` header, sends `{"type":"hello","since":<last seq or null>}` as soon as the socket opens and waits for `welcome`. The cursor advances only from what the socket delivered (event `seq` values, and `head_seq` once all announced replayed events have arrived) and is stored in SQLite. On every welcome, and on any event addressed to the driver, the app refetches `/api/v1/driver/today`. Event payloads sent to drivers are minimal, so the driver view is always read from that endpoint. On `resync_required` the cursor jumps to `head_seq` and the snapshot is refetched. The client sends an app-level ping after 25 s of silence, drops the socket if nothing comes back within 10 s, and reconnects with exponential backoff and jitter (1 s base, 30 s cap).

The banner at the top of the Today screen always says, in words, one of: online with everything synced, syncing N pending, offline (with the pending count), or that the session needs signing in again. It also shows when the data was fetched ("Data from 14:02 (5 min ago)") and whether live updates are on. The data is flagged as possibly out of date after two minutes without a live connection. The last snapshot is cached in SQLite, so the app opens with data while offline.

## Location

- Starting a shift requires choosing a location mode and ticking an explicit consent box. The API refuses `consent: false`.
- **Simulated** is the default. It needs no permission: the app generates positions starting at the shift's start point and, while a stop is `en_route`, moves toward it at about 43 km/h by straight-line interpolation. The screen labels it "Simulated location" and says positions are not read from GPS.
- **Device** mode first shows a rationale screen, then asks for foreground ("while using the app") permission only. The app never requests background location. The Android manifest blocks `ACCESS_BACKGROUND_LOCATION` and the location foreground service, and the iOS config has no "Always" usage string. If the driver declines, or the OS will not ask again, the app explains this and offers to start the shift with simulated location instead (with a link to system settings when needed). Positions are sent only while the app is in the foreground.
- In both modes the uplink accepts at most one fix every 5 seconds and posts them to `POST /api/v1/driver/locations` with UUID event ids. If the app is offline, fixes are kept in a small bounded buffer and dropped once they are older than the server would accept (about an hour). They are ephemeral and are not part of the intent queue.

## Visual design

The palette is graphite text (#1d2329) on off-white (#f6f5f2), with safety orange (#c2410c, white text) used only for primary actions. Each order status has its own colour pair and always shows a text label. Touch targets are at least 48 pt, numbers use tabular figures, and there are no gradients, translucency effects or emoji. Times are stored and sent in UTC and displayed in the workspace time zone (Australia/Melbourne) through `Intl.DateTimeFormat`, so the AEST/AEDT changes come from the IANA time zone database. The tests cover both 2026 transitions.

## Testing

Last run on Windows 11, Node 24.18, npm 11.16, on 25 December 2026:

- `npx tsc --noEmit`: passes with no errors.
- `npx jest`: 6 suites, 62 tests, all passing. They cover the sync engine (queue ordering and per-order blocking, applied, duplicate replay including a lost response, replayed conflicts, conflict review and acknowledgement, retry backoff and the cap, engine backoff on network errors and 5xx/403, rejected items and dismissal, 401 handling, proof ordering and rejection, concurrent flushes), the realtime client (hello cursor, fresh/replayed/resync_required, reconnect backoff, ping timeout, welcome timeout, stop), the permission-denied fallback, the optimistic overlay and review list, the connection banner, image sniffing and the size limit, identifiers, the location rate limit and buffer, simulated movement, and Melbourne time formatting across both DST changes.
- `npx eslint .`: no errors or warnings.
- `npx expo install --check`: dependencies match SDK 58.
- `npx expo export --platform android`: Metro bundled 705 modules into a 1.9 MB Hermes bytecode bundle. This proves the JavaScript bundles; it is not a native build.
- `npm run check:live` against the local API at http://127.0.0.1:8088: the sync engine moved `NS-1006` (driver Ben) from `assigned` to `en_route` (version 2 to 3, `applied`). Replaying the same `client_event_id` from a fresh queue returned `duplicate` and the item was removed. The order was changed exactly once.
- `npm run check:live-realtime` against the same API (read-only): `since: null` gave `fresh` and a pong; `since` equal to head gave `replayed` with 0 events; a cursor ahead of head gave `resync_required`.

## Not yet tested

- The app has **not** been run on a device, emulator or simulator, so no screen has been seen rendering, and no interaction has been tested by hand. The Android export above only shows that the JavaScript bundle builds.
- Device GPS (`expo-location`), the permission prompts, camera and photo library capture, SQLite persistence, secure-store persistence, file copying, React Native's WebSocket with custom headers, `expo-network` events and app background/foreground transitions all run only on a device. They are typechecked and bundled, but not exercised. In particular, **device location is not verified**.
- No screen-reader pass (TalkBack or VoiceOver) and no contrast measurement on a real screen. The colour pairs were chosen for WCAG AA but not measured with a tool.
- Proof upload against the live API was not exercised (it needs an order in `arrived`). The multipart field names follow the Go handler, and the engine's proof handling is unit tested with a fake transport.
- iOS was not built or run at all.
- `npm audit` reports 24 advisories (20 moderate, 4 high) in the dependency tree installed by the Expo 58 template and its tooling. They were not investigated or changed, because forced fixes would break the SDK's pinned versions.
