# Demo walkthrough

About ten minutes, using the seeded Northside workspace (3 drivers, 8 stops). Start the stack as in the README, then reset the data from **Settings → Demo data** so every run starts the same way. The Playwright suite in `web/e2e/demo-flow.spec.ts` runs the same steps.

1. **Create and assign.** Sign in as `dispatcher@northside.example`. On **Orders**, choose **New delivery**, enter a stop in Fitzroy North and save. Open it: the candidate list ranks drivers by distance from their last fresh position. Assign the top one. Another dispatcher holding an older version of the order gets a conflict instead of a silent overwrite.
2. **Live updates.** On **Live board**, start the simulator. Driver markers move, the position age updates, and the connection status shows **Live**. Stop it with **Stop**.
3. **Route planning.** On **Routes**, pick Amira and plan. The proposal is compared with the current order. NS-1008 has a window that closes before she can reach it, so it appears under **Not served** with the reason. Distances and times are labelled as straight-line estimates.
4. **Driver statuses.** In a second browser profile (or a phone-sized window), open `/driver` and sign in as `amira@northside.example`. Start the shift with simulated location and move NS-1001 to **En route**, then **Arrived**.
5. **Offline delivery.** Switch the browser offline (DevTools → Network → Offline). Mark NS-1001 delivered. The banner shows the queued action. Go back online: the queue syncs once. Resending the same batch is answered as a duplicate, and the timeline shows a single delivery.
6. **Dispatcher view.** Back on the dashboard, NS-1001 shows as delivered on the board. **History** has the audit entries and the daily report.
7. **Conflict.** Take the driver offline again and start NS-1002. While offline, reassign NS-1002 to Ben from the dashboard. When the driver reconnects, the stale action is not applied: it shows as **Needs your attention** on the driver client and as an open conflict on the board, where the dispatcher can review it.
