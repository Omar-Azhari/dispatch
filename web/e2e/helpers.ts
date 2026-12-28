import { expect, type APIRequestContext, type Page } from "@playwright/test";

// The seeded demo password. It only exists in the local demo database (see api/internal/seed).
export const DEMO_PASSWORD = process.env.DISPATCH_DEMO_PASSWORD ?? "dispatch-demo-2026";

export async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: /sign in/i }).click();
}

/** Restore the demo seed so each test starts from the same state. */
export async function resetDemo(request: APIRequestContext) {
  const login = await request.post("/api/v1/auth/login", {
    data: { email: "dispatcher@northside.example", password: DEMO_PASSWORD, client: "mobile" },
  });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  const res = await request.post("/api/v1/demo/reset", { headers: { Authorization: `Bearer ${token}` } });
  expect(res.ok()).toBeTruthy();
  await request.post("/api/v1/auth/logout", { headers: { Authorization: `Bearer ${token}` } });
}
