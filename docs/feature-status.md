# Feature status

**Tested** means an automated test covers the behaviour (test names in brackets). **Partial** means it is implemented with a named gap. **Not tested** means the code exists but has not been run in the environment it needs.

## Accounts and access

| Feature | Status |
| --- | --- |
| Cookie sessions with CSRF and Origin checks (web), bearer tokens (mobile) | Tested (`TestCSRFAndOrigin`) |
| Workspace isolation for API and realtime | Tested (`TestCrossTenantIsolation`, `TestRealtimeAuthAndScope`) |
| Dispatcher, viewer and driver roles; driver-scoped API | Tested (`TestRoleAndDriverScope`, Playwright `access.spec.ts`) |
| Uniform login errors | Tested (`TestLoginFailuresAreUniform`) |
| Rate limits on login, API calls and location fixes | Partial: implemented, no automated test |

## Orders and assignment

| Feature | Status |
| --- | --- |
| Create and edit with coordinate and time-window validation | Tested (`TestInvalidCoordinatesAndWindows`, `TestValidateCoordinate`, `TestValidateWindow`) |
| Persistent filters and search | Partial: implemented, no automated test |
| Nearest-available candidates (PostGIS distance, freshness, shift rules) | Tested (`TestAssignmentRules`, `TestFreshness`) |
| Atomic assign and reassign with version checks | Tested (`TestConcurrentAssignment`) |
| Unassign, cancel, requeue with an attempt limit | Tested (`TestDispatcherGuards`, `TestRequeueLimitAndReportRangeAndUploadErrors`) |
| Timeline, assignment history and audit log | Tested in the Playwright demo flow |

## Realtime

| Feature | Status |
| --- | --- |
| Authenticated WebSocket with sequence numbers and replay | Tested (`TestRealtimeReplayAfterDisconnect`, `TestReplayRespectsRetentionWatermark`) |
| Transactional outbox and Redis fan-out | Tested: Go tests use the in-memory broker; the Playwright suite runs against the API with Garnet (Redis protocol) |
| Backpressure: location fixes dropped first, slow clients disconnected | Tested (`TestSlowConsumerIsDisconnectedNotBlocked`) |
| Driver events reduced to the driver's own view | Tested (`TestDriverEventsDoNotRevealOtherDrivers`) |
| Duplicate and out-of-order location fixes ignored | Tested (`TestLocationOrderingAndDuplicates`) |
| Simulator with bounded speed, interval and duration; explicit start and stop | Tested (`TestSimulatorStartStopAndBounds`) |
| Reconnect, stale indicator and snapshot catch-up in the web app | Partial: replay is tested server-side; no browser test for the stale indicator |

## Route planning

| Feature | Status |
| --- | --- |
| Nearest neighbour, 2-opt and insertion repair with windows, service time and shift end | Tested (`TestTwoOptNeverWorsensAndStaysFeasible`, `TestShiftEndIsRespected`, `TestPinnedStopStaysFirst`) |
| Infeasible stops returned with a reason | Tested (`TestUnreachableWindowIsExplained`, `TestWindowClosedBeforeStart`, `TestRouteProposalExplainsInfeasibleWindow`) |
| Comparison with an exact search on small fixtures | Tested (`TestHeuristicAgainstExactOnSmallFixtures`); results in [route-comparison.md](benchmarks/route-comparison.md) |
| Optional OSRM matrix with fallback | Partial: tested against a fake server (`TestOSRMParsesTable`, `TestOSRMFallbackOnTimeout`), not against a real OSRM instance |

## Driver client and offline sync

| Feature | Status |
| --- | --- |
| Browser driver client with an IndexedDB intent queue | Tested (`queue.test.ts`, Playwright demo flow) |
| Idempotent sync by `client_event_id`, including repeated batches | Tested (`TestDriverFlowAndDuplicateSync`, Playwright demo flow) |
| Stale offline action after reassignment becomes a conflict | Tested (`TestOfflineActionAfterReassignmentIsConflict`, Playwright demo flow) |
| Later events for an order wait behind a retried one | Tested (`TestRetryBlocksLaterEventsForSameOrder`) |
| Proof photos: PNG/JPEG sniffing, size limit, metadata stripping, private storage | Tested (`TestProofUploadLimits`, `imagemeta` tests) |
| Expo driver app: sync engine, realtime client, overlay, permission fallback | Partial: 62 Jest tests on the shared core; not run on a device or emulator |
| Device GPS (browser and Expo) | Not tested with a real device |

## Operations

| Feature | Status |
| --- | --- |
| `/healthz`, `/readyz`, correlation ids, structured logs | Partial: checked by hand against the local stack, no automated test |
| Request body and upload size limits | Tested (`TestProofUploadLimits`) |
| Retention for location fixes and the event outbox | Partial: outbox pruning and the replay watermark are tested (`TestReplayRespectsRetentionWatermark`); location pruning runs in the same job without its own test |
| Daily outcome report and CSV export | Tested (`TestReportCountsDeliveries`, Playwright demo flow) |
| Docker image and Compose stack | Not tested |
| GitHub Actions workflow | Tested: API, web and mobile checks plus the Playwright suite against PostgreSQL + PostGIS and Redis service containers |
