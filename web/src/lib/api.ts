// Thin fetch client for /api/v1. Cookie sessions are same-origin; state-changing requests carry
// the CSRF token the server issued at login (kept in memory only, never in storage).

export class ApiError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  requestId?: string;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>, requestId?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
  }

  get isNetwork() {
    return this.code === "network";
  }

  /** Field-level messages from a 422 validation error, keyed by field path. */
  get fields(): Record<string, string> {
    const f = this.details?.fields;
    return f && typeof f === "object" ? (f as Record<string, string>) : {};
  }
}

let csrfToken: string | null = null;
let bearerToken: string | null = null;
let onUnauthenticated: (() => void) | null = null;

export function setCsrfToken(t: string | null | undefined) {
  csrfToken = t ?? null;
}

export function setBearerToken(t: string | null) {
  bearerToken = t;
}

export function onSessionExpired(fn: () => void) {
  onUnauthenticated = fn;
}

export interface RequestOptions {
  body?: unknown;
  signal?: AbortSignal;
  form?: FormData;
  timeoutMs?: number;
}

export async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  let body: BodyInit | undefined;
  if (opts.form) {
    body = opts.form;
  } else if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  if (method !== "GET" && csrfToken) headers["X-CSRF-Token"] = csrfToken;
  if (bearerToken) headers["Authorization"] = `Bearer ${bearerToken}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
  opts.signal?.addEventListener("abort", () => ctrl.abort(), { once: true });
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body, credentials: "same-origin", signal: ctrl.signal });
  } catch {
    throw new ApiError(0, "network", navigator.onLine ? "Could not reach the server." : "You are offline.");
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const e = (
      data as { error?: { code?: string; message?: string; details?: Record<string, unknown>; request_id?: string } }
    )?.error;
    const err = new ApiError(
      res.status,
      e?.code ?? `http_${res.status}`,
      e?.message ?? `Request failed (${res.status}).`,
      e?.details,
      e?.request_id ?? res.headers.get("X-Request-ID") ?? undefined,
    );
    if (res.status === 401 && !path.endsWith("/auth/login")) onUnauthenticated?.();
    throw err;
  }
  return data as T;
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>("GET", path, { signal }),
  post: <T>(path: string, body?: unknown) => request<T>("POST", path, { body: body ?? {} }),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, { body }),
  upload: <T>(path: string, form: FormData) => request<T>("POST", path, { form, timeoutMs: 60000 }),
};

export function qs(params: Record<string, string | number | boolean | undefined | null | string[]>) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    if (Array.isArray(v)) {
      if (v.length) u.set(k, v.join(","));
    } else u.set(k, String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : "";
}
