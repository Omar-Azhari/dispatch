import { describe, expect, it } from '@jest/globals';

import { buildDisplayOrders, buildReviewList, canAttachProof, nextStop } from '../overlay';
import type { QueueItem } from '../queue';
import type { OrderStatus, ServerConflict } from '../types';
import { order } from './fakeServer';

let seq = 0;
function transition(orderId: string, toStatus: OrderStatus, state: QueueItem['state'] = 'pending'): QueueItem {
  seq++;
  return {
    kind: 'transition',
    id: `ev_overlay_${seq}`,
    seq,
    ownerId: 'u',
    orderId,
    occurredAt: '2026-12-25T00:00:00Z',
    payload: { toStatus, reason: '', note: '', baseVersion: 1, orderReference: `NS-${orderId}` },
    state,
    attempts: 0,
    nextAttemptAt: 0,
    lastError: null,
    conflict: state === 'needs_review' ? { id: 'c1', reason: 'cancelled', message: 'cancelled', server_status: 'cancelled' } : null,
    createdAt: 0,
  };
}

describe('buildDisplayOrders', () => {
  it('uses next_statuses from the server when nothing is pending', () => {
    const [o] = buildDisplayOrders([order('A', 'en_route', { next_statuses: ['arrived', 'failed'] })], []);
    expect(o.displayStatus).toBe('en_route');
    expect(o.actions).toEqual(['arrived', 'failed']);
    expect(o.optimistic).toBe(false);
  });

  it('applies pending intents optimistically in queue order', () => {
    const items = [transition('A', 'en_route'), transition('A', 'arrived')];
    const [o] = buildDisplayOrders([order('A', 'assigned', { next_statuses: ['en_route'] })], items);
    expect(o.displayStatus).toBe('arrived');
    expect(o.optimistic).toBe(true);
    expect(o.actions).toEqual(['delivered', 'failed']);
    expect(o.pendingTransitions).toBe(2);
    expect(canAttachProof(o)).toBe(true);
  });

  it('does not apply conflicts or rejections: the server state stands', () => {
    const items = [transition('A', 'arrived', 'needs_review'), transition('A', 'delivered', 'rejected')];
    const [o] = buildDisplayOrders([order('A', 'cancelled')], items);
    expect(o.displayStatus).toBe('cancelled');
    expect(o.actions).toEqual([]);
    expect(o.needsReview).toBe(1);
    expect(o.rejected).toBe(1);
  });

  it('skips an intent that is impossible from the current status', () => {
    const [o] = buildDisplayOrders([order('A', 'delivered')], [transition('A', 'arrived')]);
    expect(o.displayStatus).toBe('delivered');
    expect(o.pendingTransitions).toBe(1);
  });

  it('offers no actions on orders no longer assigned to this driver', () => {
    const [o] = buildDisplayOrders([order('A', 'assigned', { assigned_to_you: false, next_statuses: [] })], [transition('A', 'en_route')]);
    expect(o.displayStatus).toBe('assigned');
    expect(o.actions).toEqual([]);
  });
});

describe('nextStop', () => {
  it('prefers the order in progress, then route sequence', () => {
    const orders = buildDisplayOrders([order('A', 'assigned'), order('B', 'assigned'), order('C', 'delivered')], []);
    const route = { id: 'r', version: 1, status: 'active', stale: false, stops: [
      { stop_id: 'B', reference: 'NS-B', label: '', lat: 0, lng: 0, sequence: 1, arrive_at: '', window_start: '', window_end: '', late: false },
      { stop_id: 'A', reference: 'NS-A', label: '', lat: 0, lng: 0, sequence: 2, arrive_at: '', window_start: '', window_end: '', late: false },
    ] };
    expect(nextStop(orders, route)?.id).toBe('B');
    const moving = buildDisplayOrders([order('A', 'assigned'), order('B', 'assigned')], [transition('A', 'en_route')]);
    expect(nextStop(moving, route)?.id).toBe('A');
  });
});

describe('buildReviewList', () => {
  it('merges local conflicts, rejections and server-only conflicts without duplicates', () => {
    const local = transition('A', 'arrived', 'needs_review');
    const rejected = transition('B', 'en_route', 'rejected');
    const serverSame: ServerConflict = {
      id: 'c1', order_id: 'A', order_reference: 'NS-A', client_event_id: local.id, attempted_status: 'arrived', server_status: 'cancelled',
      current_status: 'cancelled', reason: 'cancelled', occurred_at: '', detected_at: '', driver_ack_at: null, driver_note: null, resolved_at: null,
    };
    const serverOther: ServerConflict = { ...serverSame, id: 'c2', client_event_id: 'ev_other_device', order_id: 'C' };
    const list = buildReviewList([local, rejected], [serverSame, serverOther, { ...serverOther, id: 'c3', driver_ack_at: 'x' }]);
    expect(list.map((e) => e.kind)).toEqual(['local_conflict', 'rejected', 'server_conflict']);
    expect(list[2].kind === 'server_conflict' && list[2].conflict.id).toBe('c2');
  });
});
