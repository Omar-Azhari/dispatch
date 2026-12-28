import { defineConfig, devices } from "@playwright/test";

// E2E tests drive the real stack: the Vite dev server (started here if not running) proxying to
// the Go API on 127.0.0.1:8088 with a seeded demo database. See docs/runbook.md.
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: process.env.DISPATCH_WEB ?? "http://127.0.0.1:5173",
    trace: "retain-on-failure",
    deviceScaleFactor: 1,
    locale: "en-AU",
    timezoneId: "Australia/Melbourne",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], deviceScaleFactor: 1 } }],
  webServer: {
    command: "npm run dev",
    url: "http://127.0.0.1:5173",
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
