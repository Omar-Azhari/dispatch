import { ApiError, isAuthError, isTransient } from './apiClient';
import { MIN_FIX_INTERVAL_MS, RateGate } from './simulate';
import type { LocationEventWire, LocationResultWire } from './types';

export interface Fix {
  lat: number;
  lng: number;
  accuracyM?: number | null;
  recordedAt: number;
}

export interface UplinkOptions {
  send: (events: LocationEventWire[]) => Promise<LocationResultWire>;
  newId: () => string; // must return a UUID
  now?: () => number;
  minIntervalMs?: number;
  maxBuffer?: number;
  /** The server refuses fixes older than one hour; drop them a little earlier. */
  maxAgeMs?: number;
}

export interface UplinkStatus {
  buffered: number;
  lastSentAt: number | null;
  lastAccepted: number;
  lastError: string | null;
  stopped: boolean;
}

/**
 * Buffers position fixes and posts them to POST /api/v1/driver/locations.
 * At most one fix is accepted per minIntervalMs (5 s by default) regardless of how often the
 * source produces them. Fixes are ephemeral: on network failure they are kept in a small bounded
 * buffer and sent later, but old fixes are dropped rather than replayed forever.
 */
export class LocationUplink {
  private readonly o: Required<UplinkOptions>;
  private readonly gate: RateGate;
  private buffer: LocationEventWire[] = [];
  private sending = false;
  private status: UplinkStatus = { buffered: 0, lastSentAt: null, lastAccepted: 0, lastError: null, stopped: false };

  constructor(opts: UplinkOptions) {
    this.o = {
      now: Date.now,
      minIntervalMs: MIN_FIX_INTERVAL_MS,
      maxBuffer: 50,
      maxAgeMs: 55 * 60_000,
      ...opts,
    };
    this.gate = new RateGate(this.o.minIntervalMs);
  }

  get snapshot(): UplinkStatus {
    return { ...this.status, buffered: this.buffer.length };
  }

  /** Returns false when the fix was dropped by the rate limit. */
  offer(fix: Fix): boolean {
    if (!this.gate.tryAcquire(this.o.now())) return false;
    const ev: LocationEventWire = {
      event_id: this.o.newId(),
      recorded_at: new Date(fix.recordedAt).toISOString(),
      lat: fix.lat,
      lng: fix.lng,
    };
    if (fix.accuracyM != null && Number.isFinite(fix.accuracyM)) ev.accuracy_m = fix.accuracyM;
    this.buffer.push(ev);
    if (this.buffer.length > this.o.maxBuffer) this.buffer.splice(0, this.buffer.length - this.o.maxBuffer);
    return true;
  }

  async flush(): Promise<UplinkStatus> {
    if (this.sending || this.buffer.length === 0) return this.snapshot;
    const cutoff = this.o.now() - this.o.maxAgeMs;
    this.buffer = this.buffer.filter((e) => Date.parse(e.recorded_at) >= cutoff);
    if (this.buffer.length === 0) return this.snapshot;
    this.sending = true;
    const batch = this.buffer.slice(0, 50);
    try {
      const res = await this.o.send(batch);
      // Accepted, duplicate and rejected fixes are all done with: remove the batch.
      const sentIds = new Set(batch.map((e) => e.event_id));
      this.buffer = this.buffer.filter((e) => !sentIds.has(e.event_id));
      this.status = {
        ...this.status,
        lastSentAt: this.o.now(),
        lastAccepted: res.accepted,
        lastError: res.rejected.length ? res.rejected[0].message : null,
        stopped: false,
      };
    } catch (err) {
      if (isTransient(err)) {
        this.status = { ...this.status, lastError: 'Offline: position kept for a later send.' };
      } else if (isAuthError(err)) {
        this.status = { ...this.status, lastError: 'Signed out.', stopped: true };
        this.buffer = [];
      } else {
        // 409 no_active_shift and other refusals: these fixes can never be accepted.
        this.buffer = [];
        this.status = { ...this.status, lastError: err instanceof ApiError ? err.message : String(err), stopped: true };
      }
    } finally {
      this.sending = false;
    }
    return this.snapshot;
  }

  clear(): void {
    this.buffer = [];
  }
}
