import { expect, test } from "@playwright/test";
import { DEMO_PASSWORD, signIn } from "./helpers";

test("viewer can read but not change orders", async ({ page }) => {
  await signIn(page, "viewer@northside.example");
  await page.waitForURL("**/board");
  await page.goto("/orders");
  await expect(page.getByRole("table")).toBeVisible();
  await expect(page.getByRole("button", { name: "New delivery" })).toHaveCount(0);
});

test("driver is kept to the driver client and driver-scoped API", async ({ page }) => {
  await signIn(page, "ben@northside.example");
  await page.waitForURL("**/driver");
  await page.goto("/board");
  await page.waitForURL("**/driver");
  const login = await page.request.post("/api/v1/auth/login", {
    data: { email: "ben@northside.example", password: DEMO_PASSWORD, client: "mobile" },
  });
  const { token } = (await login.json()) as { token: string };
  const res = await page.request.get("/api/v1/orders", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status()).toBe(403);
});

test("wrong password shows a uniform error", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill("dispatcher@northside.example");
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test("a failed load shows an error with retry, and retry recovers", async ({ page }) => {
  await signIn(page, "dispatcher@northside.example");
  await page.waitForURL("**/board");
  let fail = true;
  await page.route("**/api/v1/orders?*", (route) =>
    fail ? route.fulfill({ status: 503, body: '{"error":{"code":"unavailable","message":"down"}}' }) : route.continue(),
  );
  await page.goto("/orders");
  await expect(page.getByRole("button", { name: /retry|try again/i })).toBeVisible({ timeout: 15_000 });
  fail = false;
  await page.getByRole("button", { name: /retry|try again/i }).click();
  await expect(page.getByRole("table")).toBeVisible();
});

test("the map falls back to a labelled schematic when tiles cannot load", async ({ page }) => {
  await page.route("https://tiles.openfreemap.org/**", (route) => route.abort());
  await signIn(page, "dispatcher@northside.example");
  await page.waitForURL("**/board");
  await expect(page.getByText("Schematic view.")).toBeVisible({ timeout: 20_000 });
  // Deliveries and drivers are still drawn on the schematic.
  await expect(page.getByRole("button", { name: /Amira Haddad/ })).toBeVisible();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: "../docs/screenshots/1280x720-board-schematic.png" });
});

test("keyboard: sign in, skip link, open and close a dialog", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").focus();
  await page.keyboard.type("dispatcher@northside.example");
  await page.keyboard.press("Tab");
  await page.keyboard.type(DEMO_PASSWORD);
  await page.keyboard.press("Enter");
  await page.waitForURL("**/board");
  await page.goto("/orders");
  await expect(page.getByRole("table")).toBeVisible();
  await page.locator("body").focus();
  await page.keyboard.press("Tab");
  await expect(page.locator(":focus")).toHaveText(/skip to content/i);
  const newButton = page.getByRole("button", { name: "New delivery" });
  await newButton.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  // Focus moves into the dialog, and Escape closes it and returns focus to the trigger.
  await expect(dialog.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(newButton).toBeFocused();
});
