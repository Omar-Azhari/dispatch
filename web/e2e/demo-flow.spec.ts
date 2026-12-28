import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { DEMO_PASSWORD, resetDemo, signIn } from "./helpers";

// The main demo flow, end to end against the real API and database. Runs serially because each
// step builds on the previous one.
test.describe.configure({ mode: "serial" });

async function axeCheck(page: Page, label: string) {
  // Let entry animations (toasts fade in over 160 ms) finish so contrast is measured at rest.
  await page.waitForTimeout(400);
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    // Map tiles and their attribution are drawn by the map library inside a canvas.
    .exclude(".maplibregl-canvas")
    .analyze();
  const serious = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(
    serious.map((v) => `${label}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target.join(" ")}`),
    `${label} has serious accessibility violations`,
  ).toEqual([]);
}

async function driverPage(browser: Browser, email: string) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await signIn(page, email);
  await page.waitForURL("**/driver");
  return { ctx, page };
}

async function bearer(page: Page, email: string) {
  const res = await page.request.post("/api/v1/auth/login", {
    data: { email, password: DEMO_PASSWORD, client: "mobile" },
  });
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { token: string }).token;
}

test.beforeAll(async ({ request }) => {
  await resetDemo(request);
});

test("1. create an order and assign it to the nearest driver", async ({ page }) => {
  await signIn(page, "dispatcher@northside.example");
  await page.waitForURL("**/board");
  await page.goto("/orders");
  await page.getByRole("button", { name: "New delivery" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Drop-off label").fill("Fitzroy North, synthetic stop FN-07");
  await dialog.getByLabel("Latitude").fill("-37.7845");
  await dialog.getByLabel("Longitude").fill("144.9790");
  await dialog.getByRole("button", { name: "Create delivery" }).click();
  await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
  await expect(page.getByText("Fitzroy North, synthetic stop FN-07").first()).toBeVisible();
  // Candidates are sorted nearest first; the first eligible one is the primary button.
  const top = page.locator(".btn-primary", { hasText: "Assign" }).first();
  const label = await top.getAttribute("aria-label");
  expect(label).toMatch(/^Assign NS-\d+ to /);
  await top.click();
  await expect(page.getByText("Assigned").first()).toBeVisible();
  await axeCheck(page, "order detail");
});

test("2. live board shows simulated updates", async ({ page }) => {
  await signIn(page, "dispatcher@northside.example");
  await page.waitForURL("**/board");
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  // The simulator card is folded on screens narrower than 1281px.
  const sim = page.locator("details.sim-card");
  if (!(await sim.evaluate((el) => (el as HTMLDetailsElement).open))) await sim.locator("summary").click();
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(sim.getByText("Running", { exact: true })).toBeVisible();
  // The simulator reports accepted fixes and the duplicates/out-of-order fixes it sent on purpose.
  await expect(sim.getByText(/[1-9]\d* fixes accepted/)).toBeVisible({ timeout: 20_000 });
  await axeCheck(page, "live board");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(sim.getByText("Stopped", { exact: true })).toBeVisible();
});

test("3. route plan explains the infeasible window", async ({ page }) => {
  await signIn(page, "dispatcher@northside.example");
  await page.waitForURL("**/board");
  await page.goto("/routes");
  await page
    .getByRole("button", { name: /Amira Haddad/ })
    .or(page.getByRole("link", { name: /Amira Haddad/ }))
    .first()
    .click();
  await expect(page.getByText(/Not guaranteed optimal/)).toBeVisible();
  await expect(page.getByText(/Straight-line estimate/)).toBeVisible();
  await expect(page.getByText(/Not served \(\d+\)/)).toBeVisible();
  await expect(page.getByText(/NS-1008/).last()).toBeVisible();
  await axeCheck(page, "routes");
});

test("4-5. driver moves through statuses, delivers offline and syncs once", async ({ browser }) => {
  const { ctx, page } = await driverPage(browser, "amira@northside.example");
  await expect(page.getByText("All synced")).toBeVisible();
  await axeCheck(page, "driver today");
  await page.locator(".drv-stop", { hasText: "NS-1001" }).click();
  await page.getByRole("button", { name: "Start driving to this stop" }).click();
  await expect(page.getByRole("button", { name: "I've arrived" })).toBeVisible();

  // No signal from here: the browser context is offline.
  await ctx.setOffline(true);
  await page.getByRole("button", { name: "I've arrived" }).click();
  await page.getByRole("button", { name: "Mark delivered" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByLabel("Handed to the recipient").check();
  await dlg.getByRole("button", { name: "Confirm delivery" }).click();
  await expect(page.getByText(/Offline · \d+ waiting/)).toBeVisible();
  await axeCheck(page, "driver stop offline");

  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("All synced")).toBeVisible({ timeout: 20_000 });

  // Resend the same batch on purpose: the server reports repeats and changes nothing. The app
  // returned to Today after the delivery; the last batch is kept in memory, so no reload here.
  await expect(page.getByRole("region", { name: /Finished/ })).toContainText("NS-1001");
  await page.getByRole("button", { name: /resend the last batch/i }).click();
  await expect(page.getByText(/repeat/i).first()).toBeVisible();

  const token = await bearer(page, "dispatcher@northside.example");
  const res = await page.request.get("/api/v1/orders?q=NS-1001", { headers: { Authorization: `Bearer ${token}` } });
  const body = (await res.json()) as { items: { id: string; status: string }[] };
  expect(body.items[0].status).toBe("delivered");
  const detail = await page.request.get(`/api/v1/orders/${body.items[0].id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const d = (await detail.json()) as { timeline: { to_status: string }[] };
  expect(d.timeline.filter((t) => t.to_status === "delivered")).toHaveLength(1);
  await ctx.close();
});

test("6-7. stale offline action after reassignment becomes a conflict for review", async ({ browser, page }) => {
  const driver = await driverPage(browser, "amira@northside.example");
  await expect(driver.page.locator(".drv-stop", { hasText: "NS-1002" })).toBeVisible();
  await driver.ctx.setOffline(true);
  await driver.page.locator(".drv-stop", { hasText: "NS-1002" }).click();
  await driver.page.getByRole("button", { name: "Start driving to this stop" }).click();
  await expect(driver.page.getByText(/Waiting to sync|Offline/).first()).toBeVisible();

  // Meanwhile dispatch reassigns NS-1002 to Ben.
  await signIn(page, "dispatcher@northside.example");
  await page.waitForURL("**/board");
  await page.goto("/orders?q=NS-1002");
  await page.getByRole("link", { name: "NS-1002" }).click();
  await page.getByRole("button", { name: "Assign NS-1002 to Ben Okafor" }).click();
  await expect(page.getByText("Ben Okafor").first()).toBeVisible();

  // Amira reconnects: her queued change is not applied; it needs review.
  await driver.ctx.setOffline(false);
  await driver.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await driver.page.goto("/driver");
  await expect(driver.page.getByText("Needs your attention")).toBeVisible({ timeout: 20_000 });
  await driver.ctx.close();

  await page.goto("/board?tab=conflicts");
  await page.getByRole("button", { name: "Review" }).first().click();
  const dlg = page.getByRole("dialog");
  await dlg.getByRole("button", { name: "Keep server state" }).click();
  await expect(dlg).toBeHidden();

  await page.goto("/history?tab=audit");
  const table = page.getByRole("table");
  await expect(table.getByRole("cell", { name: "conflict.dismissed" }).first()).toBeVisible();
  await expect(table.getByRole("cell", { name: "sync.conflict" }).first()).toBeVisible();
  await axeCheck(page, "audit");
  await page.goto("/history");
  await expect(page.getByText("Outcomes by day")).toBeVisible();
  await axeCheck(page, "report");
});
