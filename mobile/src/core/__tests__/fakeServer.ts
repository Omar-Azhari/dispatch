// In-memory model of POST /api/v1/driver/sync semantics (dispatch/api/internal/app/driver.go),
// used to exercise the sync engine without a device or a network.
import { NetworkError } from '../apiClient';
import type { ProofItem } from '../queue';
import type { SyncTransport } from '../syncEngine';
import { canDriverTransition } from '../transitions';
import type { DriverOrder, OrderStatus, SyncInputWire, SyncResponseWire, SyncResultWire } from '../types';

export function order(id: string, status: OrderStatus, extra: Partial<DriverOrder> = {}): DriverOrder {
  return {
    id,
    reference: `NS-${id}`,
    status,
    priority: 'standard',
    dropoff: { label: 'Somewhere', lat: -37.81, lng: 144.96 },
    window: { start: '2026-12-24T22:00:00Z', end: '2026-12-25T00:00:00Z' },
    service_minutes: 5,
    notes: '',
    recipient_placeholder: 'Recipient',
    version: 1,
    assigned_to_you: true,
    next_statuses: [],
    failure_reason: null,
    delivered_at: null,
    proof_count: 0,
    ...extra,
  };
}

export class FakeServer implements SyncTransport {
  statuses = new Map<string, OrderStatus>();
  cancelled = new Set<string>();
  stored = new Map<string, SyncResultWire>();
  shiftActive = true;
  syncCalls: SyncInputWire[] = [];
  proofCalls: string[] = [];
  acks: { id: string; note: string }[] = [];
  /** When set, the next sync request is processed but its response is "lost" (NetworkError). */
  loseNextResponse = false;
  /** When set, requests fail before reaching the server. */
  offline = false;
  nextConflictId = 1;
  proofError: Error | null = null;

  async sync(input: SyncInputWire): Promise<SyncResponseWire> {
    if (this.offline) throw new NetworkError('Network request failed');
    this.syncCalls.push(JSON.parse(JSON.stringify(input)));
    const results: SyncResultWire[] = [];
    for (const ev of input.events) {
      const prev = this.stored.get(ev.client_event_id);
      if (prev) {
        results.push({ ...prev, outcome: 'duplicate' });
        continue;
      }
      const cur = this.statuses.get(ev.order_id);
      if (!cur) {
        const r: SyncResultWire = { client_event_id: ev.client_event_id, outcome: 'rejected', error: { code: 'not_found', message: 'order not found' } };
        this.stored.set(ev.client_event_id, r);
        results.push(r);
        continue;
      }
      if (this.cancelled.has(ev.order_id) || !canDriverTransition(cur, ev.to_status)) {
        const r: SyncResultWire = {
          client_event_id: ev.client_event_id,
          outcome: 'conflict',
          order: order(ev.order_id, cur),
          conflict: {
            id: `c${this.nextConflictId++}`,
            reason: this.cancelled.has(ev.order_id) ? 'cancelled' : 'invalid_transition',
            message: `NS-${ev.order_id} is ${cur} on the server; it cannot move to ${ev.to_status}.`,
            server_status: cur,
          },
        };
        this.stored.set(ev.client_event_id, r);
        results.push(r);
        continue;
      }
      if (!this.shiftActive) {
        results.push({ client_event_id: ev.client_event_id, outcome: 'retry', error: { code: 'no_active_shift', message: 'Start your shift to sync this change.' } });
        continue;
      }
      this.statuses.set(ev.order_id, ev.to_status);
      const r: SyncResultWire = { client_event_id: ev.client_event_id, outcome: 'applied', order: order(ev.order_id, ev.to_status) };
      this.stored.set(ev.client_event_id, r);
      results.push(r);
    }
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw new NetworkError('connection reset after the server processed the request');
    }
    return {
      results,
      applied: results.filter((r) => r.outcome === 'applied').length,
      duplicates: results.filter((r) => r.outcome === 'duplicate').length,
      conflicts: results.filter((r) => r.outcome === 'conflict').length,
      rejected: results.filter((r) => r.outcome === 'rejected').length,
      retry: results.filter((r) => r.outcome === 'retry').length,
      server_time: new Date(0).toISOString(),
    };
  }

  async uploadProof(item: ProofItem): Promise<void> {
    if (this.offline) throw new NetworkError('Network request failed');
    if (this.proofError) throw this.proofError;
    this.proofCalls.push(item.id);
  }

  async ackConflict(id: string, note: string): Promise<void> {
    if (this.offline) throw new NetworkError('Network request failed');
    this.acks.push({ id, note });
  }
}

/** Deterministic id source: ev_test_0001, ev_test_0002, ... */
export function idSequence(prefix = 'ev_test_'): () => string {
  let n = 0;
  return () => `${prefix}${String(++n).padStart(4, '0')}`;
}

export class Clock {
  t = Date.parse('2026-12-25T00:00:00Z');
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}
