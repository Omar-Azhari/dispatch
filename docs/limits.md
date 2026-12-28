# Privacy, licensing and routing limits

## Data in this repository

- **Synthetic data only.** All deliveries, drivers, recipients and places are fictional. Drop-off labels name a real Melbourne suburb plus "synthetic stop" and a code. Coordinates are jittered points in those suburbs, not addresses. Recipients are placeholders ("Recipient (placeholder)").
- **Accounts.** Demo accounts use the reserved `.example` domain. The shared demo password exists only in the seed code and the local database.
- **No secrets.** There are no API keys, tokens or real credentials. The only passwords present are local-development placeholders for a loopback-only database (`dispatch_local_dev`) and the CI service container. They are labelled as such.
- **No metrics about customers or the business.** Report figures come from the synthetic seed history. The benchmark files record the machine, date and conditions of a single local run.

## Location privacy

- **Simulated by default.** Driver positions come from the simulator. The demo never tracks a real person.
- **Device location is opt-in per shift.** In the browser driver client, the driver must pick "device location" when starting a shift and tick an explicit consent checkbox. The server records the mode and consent time on the shift and refuses location fixes without an active, consented shift.
- **Foreground only.** The browser client watches position only while the page is visible and stops when it is hidden. The Expo app requests foreground permission only, and falls back to simulated mode if permission is denied. No background location is collected anywhere.
- **Retention.** Raw fixes are kept for `LOCATION_RETENTION` (7 days by default), then deleted by the hourly retention job. Only the newest position per driver is kept beyond that.
- **Proof photos.** EXIF, XMP and text metadata is stripped on upload; phone photos can carry GPS coordinates. Images are stored privately and served only to the workspace's dispatchers and viewers and to the assigned driver.
- **Not verified:** device GPS mode has not been tested with a real device or real GPS. It needs a secure context (HTTPS or localhost) and a browser that grants geolocation.

## Map tiles and data licensing

- **Basemap.** [OpenFreeMap](https://openfreemap.org) "Positron" style, a free public instance without an API key. It shows map data © [OpenMapTiles](https://www.openmaptiles.org/) and © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under the ODbL. The attribution control is always shown on the map.
- **Fair use.** OpenFreeMap's public instance is offered for reasonable use. A production deployment with real traffic should review its terms or self-host tiles.
- **Fallback.** If tiles cannot load (offline, blocked, or the provider is down), the map switches to a labelled schematic. It keeps the same coordinates and scale, with no streets. No tiles are fabricated.
- **OpenStreetMap links.** The driver client links to openstreetmap.org for a stop's location. No geocoding or routing service is called.

## Routing and ETA limits

- **Straight-line estimates by default.** Distance is the great-circle distance × a detour factor (1.30 by default), at an assumed average speed (25 km/h by default). Both are workspace settings. The estimate ignores roads, one-way streets, turn restrictions and traffic. Every plan names its source, and the UI labels times as estimates.
- **No live ETAs.** Arrival times are computed from the estimate and the current sequence. They are not traffic-aware and must not be presented as live.
- **OSRM is optional and unverified.** If `OSRM_URL` is set, the planner requests a road distance/duration matrix and labels the plan with OSRM as the source. It falls back to the estimate if the request fails, and the plan says so. That path has not been tested against a real OSRM server.
- **Heuristic, not optimal.** Plans come from nearest neighbour, 2-opt and insertion repair. They are not guaranteed optimal. On sets of 8 stops or fewer an exact enumeration is used as a reference. See [ADR 0002](adr/0002-heuristic-routing.md).
- **Single vehicle.** Planning orders one driver's stops. There is no multi-vehicle optimisation, capacity model or break scheduling.

## Security and accessibility scope

- Security: the [threat model](threat-model.md) is a design review. There has been no penetration test or external review, and no compliance certification.
- Accessibility: the main screens are checked with axe-core (WCAG 2.2 A/AA rules) in the Playwright suite, and the report chart palette was checked for contrast and colour-vision separation. This is not a full conformance audit, and there has been no screen-reader testing.
- Performance: the only figures are from a single local run ([local-api-run.md](benchmarks/local-api-run.md)). There are no production numbers.
