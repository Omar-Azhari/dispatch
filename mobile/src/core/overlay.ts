import type { QueueItem } from './queue';
import { canDriverTransition, nextDriverStatuses } from './transitions';
import type { DriverOrder, OrderStatus, RoutePlan, ServerConflict } from './types';

export interface DisplayOrder extends DriverOrder {
  /** Status shown on this device: the server status with unconfirmed local intents applied. */
  displayStatus: OrderStatus;
  /** Next actions to offer the driver. */
  actions: OrderStatus[];
  /** True when displayStatus comes from intents the server has not confirmed yet. */
  optimistic: boolean;
  pendingTransitions: number;
  pendingProofs: number;
  needsReview: number;
  rejected: number;
}

/**
 * Applies pending (unsent or retrying) transitions on top of the last server snapshot, in queue
 * order. Conflicts and rejections are not applied: the server state stands and the item is shown
 * for review instead. An intent that is not valid from the current display status is skipped
 * here (the server will judge it), so the display never shows an impossible state.
 */
export function buildDisplayOrders(orders: DriverOrder[], items: QueueItem[]): DisplayOrder[] {
  const sorted = [...items].sort((a, b) => a.seq - b.seq);
  return orders.map((o) => {
    let status = o.status;
    let optimistic = false;
    let pendingTransitions = 0;
    let pendingProofs = 0;
    let needsReview = 0;
    let rejected = 0;
    for (const it of sorted) {
      if (it.orderId !== o.id) continue;
      if (it.state === 'needs_review') needsReview++;
      if (it.state === 'rejected') rejected++;
      if (it.state !== 'pending') continue;
      if (it.kind === 'proof') {
        pendingProofs++;
        continue;
      }
      pendingTransitions++;
      if (o.assigned_to_you && canDriverTransition(status, it.payload.toStatus)) {
        status = it.payload.toStatus;
        optimistic = true;
      }
    }
    let actions: OrderStatus[] = [];
    if (o.assigned_to_you) {
      actions = optimistic ? nextDriverStatuses(status) : o.next_statuses.filter((s) => canDriverTransition(status, s));
    }
    return { ...o, displayStatus: status, actions, optimistic, pendingTransitions, pendingProofs, needsReview, rejected };
  });
}

export function canAttachProof(o: DisplayOrder): boolean {
  return o.assigned_to_you && (o.displayStatus === 'arrived' || o.displayStatus === 'delivered' || o.displayStatus === 'failed');
}

/**
 * The stop the driver is working on or should drive to next: an order already en route or
 * arrived, otherwise the first assigned order in route-plan sequence, otherwise by window start.
 */
export function nextStop(orders: DisplayOrder[], route: RoutePlan | null): DisplayOrder | null {
  const mine = orders.filter((o) => o.assigned_to_you);
  const active = mine.find((o) => o.displayStatus === 'en_route') ?? mine.find((o) => o.displayStatus === 'arrived');
  if (active) return active;
  const assigned = mine.filter((o) => o.displayStatus === 'assigned');
  if (assigned.length === 0) return null;
  const seq = new Map<string, number>();
  for (const s of route?.stops ?? []) seq.set(s.stop_id, s.sequence);
  return [...assigned].sort((a, b) => {
    const sa = seq.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const sb = seq.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return Date.parse(a.window.start) - Date.parse(b.window.start);
  })[0];
}

/** Sort for the stop list: route sequence when a plan exists, otherwise window start. Closed orders last. */
export function sortStops(orders: DisplayOrder[], route: RoutePlan | null): DisplayOrder[] {
  const seq = new Map<string, number>();
  for (const s of route?.stops ?? []) seq.set(s.stop_id, s.sequence);
  const closed = (o: DisplayOrder) => (o.displayStatus === 'delivered' || o.displayStatus === 'failed' || o.displayStatus === 'cancelled' ? 1 : 0);
  return [...orders].sort((a, b) => {
    const ca = closed(a);
    const cb = closed(b);
    if (ca !== cb) return ca - cb;
    const sa = seq.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const sb = seq.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return Date.parse(a.window.start) - Date.parse(b.window.start);
  });
}

export type ReviewEntry =
  | { kind: 'local_conflict'; key: string; item: QueueItem }
  | { kind: 'rejected'; key: string; item: QueueItem }
  | { kind: 'server_conflict'; key: string; conflict: ServerConflict };

/**
 * Everything that needs the driver's attention: local intents that conflicted or were rejected,
 * plus open conflicts the server reports that this device has no local record of.
 */
export function buildReviewList(items: QueueItem[], serverConflicts: ServerConflict[]): ReviewEntry[] {
  const out: ReviewEntry[] = [];
  const knownConflictIds = new Set<string>();
  const knownEventIds = new Set<string>();
  for (const it of [...items].sort((a, b) => a.seq - b.seq)) {
    if (it.state === 'needs_review') {
      out.push({ kind: 'local_conflict', key: `item:${it.id}`, item: it });
      if (it.conflict?.id) knownConflictIds.add(it.conflict.id);
      knownEventIds.add(it.id);
    } else if (it.state === 'rejected') {
      out.push({ kind: 'rejected', key: `item:${it.id}`, item: it });
    }
  }
  for (const c of serverConflicts) {
    if (c.driver_ack_at || c.resolved_at) continue;
    if (knownConflictIds.has(c.id) || knownEventIds.has(c.client_event_id)) continue;
    out.push({ kind: 'server_conflict', key: `conflict:${c.id}`, conflict: c });
  }
  return out;
}
