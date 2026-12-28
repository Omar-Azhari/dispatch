import type {
  ApiErrorBody,
  DriverToday,
  LocationEventWire,
  LocationResultWire,
  LoginResponse,
  Shift,
  SyncInputWire,
  SyncResponseWire,
} from './types';

// Error raised for any non-2xx response. Carries the server's error envelope
// ({"error":{"code","message","details","request_id"}}).
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly requestId?: string;
  readonly retryAfterMs?: number;

  constructor(status: number, body: ApiErrorBody, retryAfterMs?: number) {
    super(body.message || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body.code || 'http_error';
    this.details = body.details;
    this.requestId = body.request_id;
    this.retryAfterMs = retryAfterMs;
  }
}

// Raised when no HTTP response arrived: offline, DNS failure, refused connection or timeout.
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

// Transient = worth retrying later without changing the request.
export function isTransient(err: unknown): boolean {
  if (err instanceof NetworkError) return true;
  if (err instanceof ApiError) {
    return err.status === 408 || err.status === 425 || err.status === 429 || err.status >= 500;
  }
  return false;
}

export function isAuthError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

export function describeError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof NetworkError) return 'Cannot reach the server. Changes are kept on this device.';
  if (err instanceof Error) return err.message;
  return 'Unexpected error.';
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  baseUrl: string;
  getToken: () => string | null;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export class ApiClient {
  readonly baseUrl: string;
  private readonly getToken: () => string | null;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: ApiClientOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.getToken = opts.getToken;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  url(path: string): string {
    return this.baseUrl + path;
  }

  async request<T>(method: string, path: string, body?: unknown, extraInit?: RequestInit): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = this.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload: BodyInit | undefined;
    if (body instanceof FormData) {
      payload = body;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path), {
        method,
        headers,
        body: payload,
        signal: controller?.signal,
        ...extraInit,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new NetworkError(msg || 'Network request failed');
    } finally {
      if (timer) clearTimeout(timer);
    }
    const text = await res.text().catch(() => '');
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) {
      const env = (json as { error?: ApiErrorBody } | null)?.error;
      const retryAfter = Number(res.headers?.get?.('Retry-After'));
      throw new ApiError(
        res.status,
        env ?? { code: 'http_error', message: `Server returned HTTP ${res.status}.` },
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
      );
    }
    return json as T;
  }

  // ---- endpoints used by the driver app ----

  login(email: string, password: string): Promise<LoginResponse> {
    return this.request('POST', '/api/v1/auth/login', { email, password, client: 'mobile' });
  }

  logout(): Promise<void> {
    return this.request('POST', '/api/v1/auth/logout');
  }

  meta(): Promise<{ demo_mode: boolean; max_proof_bytes: number; demo_accounts: { email: string; role: string }[] | null }> {
    return this.request('GET', '/api/v1/meta');
  }

  today(): Promise<DriverToday> {
    return this.request('GET', '/api/v1/driver/today');
  }

  startShift(locationMode: 'simulated' | 'device', consent: boolean): Promise<Shift> {
    return this.request('POST', '/api/v1/driver/shift/start', { location_mode: locationMode, consent });
  }

  endShift(): Promise<Shift> {
    return this.request('POST', '/api/v1/driver/shift/end');
  }

  sync(input: SyncInputWire): Promise<SyncResponseWire> {
    return this.request('POST', '/api/v1/driver/sync', input);
  }

  sendLocations(events: LocationEventWire[]): Promise<LocationResultWire> {
    return this.request('POST', '/api/v1/driver/locations', { events });
  }

  uploadProof(orderId: string, form: FormData): Promise<{ created: boolean; proof: { id: string } }> {
    return this.request('POST', `/api/v1/driver/orders/${encodeURIComponent(orderId)}/proofs`, form);
  }

  ackConflict(conflictId: string, note: string): Promise<unknown> {
    return this.request('POST', `/api/v1/driver/conflicts/${encodeURIComponent(conflictId)}/ack`, { note });
  }

  realtimeUrl(): string {
    return this.baseUrl.replace(/^http/i, 'ws') + '/api/v1/realtime';
  }
}
