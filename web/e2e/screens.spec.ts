import { test } from "@playwright/test";
import { signIn } from "./helpers";

// Captures the main screens at the supported viewports, for visual review and the docs.
// Run with SCREENSHOTS=1; skipped otherwise so the normal suite stays fast.
const VIEWPORTS = [
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1024x768", width: 1024, height: 768 },
  { name: "390x844", width: 390, height: 844 },
];
const PAGES = ["/board", "/orders", "/drivers", "/routes", "/history", "/settings"];
const OUT = process.env.SCREENSHOT_DIR ?? "../docs/screenshots";

test.skip(!process.env.SCREENSHOTS, "set SCREENSHOTS=1 to capture");

for (const vp of VIEWPORTS) {
  test(`console screens at ${vp.name}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await signIn(page, "dispatcher@northside.example");
    await page.waitForURL("**/board");
    for (const path of PAGES) {
      await page.goto(path);
      // The realtime socket and map tiles keep the network busy, so wait for content instead.
      await page.locator("main h1, main h2, .kpis").first().waitFor();
      await page.waitForTimeout(2500);
      await page.screenshot({ path: `${OUT}/${vp.name}${path.replace(/\//g, "-")}.png` });
    }
  });
}

test("login and driver screens", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/login");
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/1440x900-login.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "amira@northside.example");
  await page.waitForURL("**/driver");
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/390x844-driver.png`, fullPage: true });
});
