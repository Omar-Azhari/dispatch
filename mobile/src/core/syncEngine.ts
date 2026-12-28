import { ApiError, isAuthError, isTransient } from './apiClient';
import { backoffDelay, SYNC_BACKOFF, type BackoffPolicy } from './backoff';
import { isValidClientId } from './ids';
import type { ItemError, ProofItem, ProofPayload, QueueItem, QueueStorage, TransitionItem } from './queue';
import { validateFailureInput } from './transitions';
import type { DriverOrder, OrderStatus, SyncConflictInfo, SyncInputWire, SyncResponseWire, SyncResultWire } from './types';

// Network port. Implementations throw ApiError for HTTP errors and NetworkError when no response
// arrived (see apiClient.ts); the engine classifies those errors, so transports stay thin.
export interface SyncTransport {
  sync(input: SyncInputWire): Promise<SyncResponseWire>;
  uploadProof(item: ProofItem): Promise<void>;
  ackConflict(conflictId: string, note: string): Promise<void>;
}

export type EngineEvent =
  | { type: 'enqueued'; item: QueueItem }
  | { type: 'applied'; item: QueueItem; order?: DriverOrder; noop?: boolean }
  | { type: 'duplicate'; item: QueueItem; order?: DriverOrder }
  | { type: 'conflict'; item: QueueItem; conflict: SyncConflictInfo; order?: DriverOrder }
  | { type: 'rejected'; item: QueueItem; error: ItemError }
  | { type: 'retry_scheduled'; item: QueueItem; delayMs: number; error: ItemError | null }
  | { type: 'proof_uploaded'; item: ProofItem }
  | { type: 'acknowledged'; conflictId: string; item: QueueItem | null }
  | { type: 'removed'; item: QueueItem }
  | { type: 'network_error'; delayMs: number; message: string }
  | { type: 'auth_required'; message: string }
  | { type: 'forbidden'; message: string };

export interface FlushReport {
  sent: number;
  applied: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  retried: number;
  proofsUploaded: number;
  stoppedBy: 'network' | 'auth' | 'forbidden' | null;
}

export interface SyncEngineOptions {
  storage: QueueStorage;
  transport: SyncTransport;
  ownerId: string;
  deviceId: string;
  newId: () => string;
  now?: () => number;
  random?: () => number;
  backoff?: BackoffPolicy;
  maxBatch?: number;
  onEvent?: (e: EngineEvent) => void;
}

export interface TransitionIntent {
  orderId: string;
  orderReference: string;
  toStatus: OrderStatus;
  baseVersion: number;
  reason?: string;
  note?: string;
}

export interface ProofIntent {
  orderId: string;
  orderReference: string;
  fileUri: string;
  mimeType: ProofPayload['mimeType'];
  sizeBytes: number;
}

const MAX_SERVER_BATCH = 100; // maxSyncBatch in dispatch/api/internal/app/driver.go
const MAX_PASSES = 25;

function emptyReport(): FlushReport {
  return { sent: 0, applied: 0, duplicates: 0, conflicts: 0, rejected: 0, retried: 0, proofsUploaded: 0, stoppedBy: null };
}

function toItemError(err: unknown): ItemError {
  if (err instanceof ApiError) return { code: err.code, message: err.message };
  if (err instanceof Error) return { code: 'error', message: err.message };
  return { code: 'error', message: String(err) };
}

/**
 * Offline intent queue and its sync loop.
 *
 * Ordering: items are considered in insertion order. Within one order, only the oldest unsettled
 * item is ever in flight, so a later intent (arrived) is never judged by the server before an
 * earlier one (en_route) has been applied. Items for different orders are batched together.
 *
 * Outcomes (POST /api/v1/driver/sync):
 *   applied            remove the item
 *   duplicate          the server already has it (replay): remove the item. A replay of an
 *                      earlier conflict or rejection carries that conflict or error, and is
 *                      treated as that outcome instead, so it is never lost.
 *   conflict           keep as needs_review with the server's message until acknowledged
 *   rejected           keep as rejected with the error until dismissed
 *   retry              keep pending, retry with exponential backoff and jitter
 * A request that gets no response (or 408/425/429/5xx) stops the pass and backs off the whole
 * engine. 401 stops the engine until the driver signs in again.
 */
export class SyncEngine {
  private readonly storage: QueueStorage;
  private readonly transport: SyncTransport;
  private readonly ownerId: string;
  private readonly deviceId: string;
  private readonly newId: () => string;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly policy: BackoffPolicy;
  private readonly maxBatch: number;
  private readonly onEvent: (e: EngineEvent) => void;

  private running: Promise<FlushReport> | null = null;
  private rerun = false;
  private failures = 0;
  private backoffUntil = 0;
  private authBlocked = false;

  constructor(opts: SyncEngineOptions) {
    this.storage = opts.storage;
    this.transport = opts.transport;
    this.ownerId = opts.ownerId;
    this.deviceId = opts.deviceId;
    this.newId = opts.newId;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.policy = opts.backoff ?? SYNC_BACKOFF;
    this.maxBatch = Math.min(opts.maxBatch ?? MAX_SERVER_BATCH, MAX_SERVER_BATCH);
    this.onEvent = opts.onEvent ?? (() => {});
    if (!isValidClientId(this.deviceId)) {
      throw new Error('device_id must be 8–64 URL-safe characters');
    }
  }

  get isAuthBlocked(): boolean {
    return this.authBlocked;
  }

  get engineBackoffUntil(): number {
    return this.backoffUntil;
  }

  list(): Promise<QueueItem[]> {
    return this.storage.list(this.ownerId);
  }

  private makeId(): string {
    const id = this.newId();
    if (!isValidClientId(id)) throw new Error(`invalid client_event_id ${id}`);
    return id;
  }

  async enqueueTransition(intent: TransitionIntent): Promise<TransitionItem> {
    if (intent.toStatus === 'failed') {
      const check = validateFailureInput(intent.reason ?? null, intent.note ?? '');
      if (!check.ok) throw new Error(check.message);
    }
    const now = this.now();
    const item = (await this.storage.insert({
      kind: 'transition',
      id: this.makeId(),
      ownerId: this.ownerId,
      orderId: intent.orderId,
      occurredAt: new Date(now).toISOString(),
      payload: {
        toStatus: intent.toStatus,
        reason: (intent.reason ?? '').trim(),
        note: (intent.note ?? '').trim(),
        baseVersion: intent.baseVersion,
        orderReference: intent.orderReference,
      },
      state: 'pending',
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      conflict: null,
      createdAt: now,
    })) as TransitionItem;
    this.onEvent({ type: 'enqueued', item });
    return item;
  }

  async enqueueProof(intent: ProofIntent): Promise<ProofItem> {
    const now = this.now();
    const item = (await this.storage.insert({
      kind: 'proof',
      id: this.makeId(),
      ownerId: this.ownerId,
      orderId: intent.orderId,
      occurredAt: new Date(now).toISOString(),
      payload: {
        fileUri: intent.fileUri,
        mimeType: intent.mimeType,
        sizeBytes: intent.sizeBytes,
        kind: 'photo',
        orderReference: intent.orderReference,
      },
      state: 'pending',
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      conflict: null,
      createdAt: now,
    })) as ProofItem;
    this.onEvent({ type: 'enqueued', item });
    return item;
  }

  /** Clears the auth block after the driver signs in again with the same account. */
  resumeAfterSignIn(): void {
    this.authBlocked = false;
  }

  /**
   * Items that may be sent now, oldest first: the head (oldest pending item) of each order whose
   * retry time has passed. needs_review and rejected items are settled and do not block.
   */
  static eligible(items: QueueItem[], now: number): QueueItem[] {
    const seen = new Set<string>();
    const out: QueueItem[] = [];
    for (const it of [...items].sort((a, b) => a.seq - b.seq)) {
      if (it.state !== 'pending') continue;
      if (seen.has(it.orderId)) continue;
      seen.add(it.orderId);
      if (it.nextAttemptAt > now) continue;
      out.push(it);
    }
    return out;
  }

  /** Earliest time something could be sent, or null when nothing is pending. */
  async nextWakeAt(): Promise<number | null> {
    const items = await this.list();
    const heads = new Map<string, QueueItem>();
    for (const it of items) {
      if (it.state === 'pending' && !heads.has(it.orderId)) heads.set(it.orderId, it);
    }
    if (heads.size === 0 || this.authBlocked) return null;
    let earliest = Infinity;
    for (const it of heads.values()) earliest = Math.min(earliest, it.nextAttemptAt);
    return Math.max(earliest, this.backoffUntil);
  }

  /**
   * Sends what can be sent. Concurrent calls share one run; a call made during a run causes one
   * more pass after it. force ignores the engine-wide network backoff (not per-item retry times).
   */
  flush(opts: { force?: boolean } = {}): Promise<FlushReport> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    const run = async (): Promise<FlushReport> => {
      let total = emptyReport();
      let force = opts.force ?? false;
      do {
        this.rerun = false;
        const r = await this.flushOnce(force);
        force = false;
        total = {
          sent: total.sent + r.sent,
          applied: total.applied + r.applied,
          duplicates: total.duplicates + r.duplicates,
          conflicts: total.conflicts + r.conflicts,
          rejected: total.rejected + r.rejected,
          retried: total.retried + r.retried,
          proofsUploaded: total.proofsUploaded + r.proofsUploaded,
          stoppedBy: r.stoppedBy,
        };
        if (r.stoppedBy) break;
      } while (this.rerun);
      return total;
    };
    this.running = run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async flushOnce(force: boolean): Promise<FlushReport> {
    const report = emptyReport();
    if (this.authBlocked) {
      report.stoppedBy = 'auth';
      return report;
    }
    if (!force && this.now() < this.backoffUntil) {
      return report;
    }
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const eligible = SyncEngine.eligible(await this.list(), this.now());
      if (eligible.length === 0) break;
      let settled = 0;
      // Preserve queue order: a run of transitions becomes one batch, a proof is sent alone.
      let i = 0;
      while (i < eligible.length) {
        const it = eligible[i];
        if (it.kind === 'proof') {
          const stop = await this.sendProof(it, report);
          if (stop) return report;
          settled++; // uploaded (removed) or rejected: either way the item is settled
          i++;
          continue;
        }
        const batch: TransitionItem[] = [];
        while (i < eligible.length && eligible[i].kind === 'transition' && batch.length < this.maxBatch) {
          batch.push(eligible[i] as TransitionItem);
          i++;
        }
        const res = await this.sendBatch(batch, report);
        if (res.stop) return report;
        settled += res.settled;
      }
      if (settled === 0) break; // everything was rescheduled; wait for the next wake-up
    }
    return report;
  }

  private onTransportFailure(err: unknown, report: FlushReport): boolean {
    if (isAuthError(err)) {
      this.authBlocked = true;
      report.stoppedBy = 'auth';
      this.onEvent({ type: 'auth_required', message: (err as ApiError).message });
      return true;
    }
    const forbidden = err instanceof ApiError && err.status === 403;
    if (forbidden || isTransient(err)) {
      // Keep everything pending and back off the whole engine, so a refusal or an outage never
      // turns into a tight retry loop.
      this.failures++;
      let delay = backoffDelay(this.failures, this.policy, this.random);
      if (err instanceof ApiError && err.retryAfterMs) delay = Math.max(delay, err.retryAfterMs);
      this.backoffUntil = this.now() + delay;
      if (forbidden) {
        report.stoppedBy = 'forbidden';
        this.onEvent({ type: 'forbidden', message: (err as ApiError).message });
      } else {
        report.stoppedBy = 'network';
        this.onEvent({ type: 'network_error', delayMs: delay, message: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    return false;
  }

  private async sendBatch(batch: TransitionItem[], report: FlushReport): Promise<{ stop: boolean; settled: number }> {
    const input: SyncInputWire = {
      device_id: this.deviceId,
      source: 'driver_app',
      events: batch.map((it) => ({
        client_event_id: it.id,
        order_id: it.orderId,
        to_status: it.payload.toStatus,
        reason: it.payload.reason,
        note: it.payload.note,
        occurred_at: it.occurredAt,
        base_version: it.payload.baseVersion,
      })),
    };
    report.sent += batch.length;
    let resp: SyncResponseWire;
    try {
      resp = await this.transport.sync(input);
    } catch (err) {
      if (this.onTransportFailure(err, report)) return { stop: true, settled: 0 };
      // A non-transient 4xx for the whole request: nothing in it can succeed as sent.
      const e = toItemError(err);
      for (const it of batch) {
        await this.storage.update(it.id, { state: 'rejected', lastError: e, attempts: it.attempts + 1 });
        report.rejected++;
        this.onEvent({ type: 'rejected', item: { ...it, state: 'rejected', lastError: e }, error: e });
      }
      return { stop: false, settled: batch.length };
    }
    this.failures = 0;
    this.backoffUntil = 0;
    const byId = new Map<string, SyncResultWire>();
    for (const r of resp.results ?? []) byId.set(r.client_event_id, r);
    let settled = 0;
    for (const it of batch) {
      const r = byId.get(it.id);
      settled += (await this.applyResult(it, r, report)) ? 1 : 0;
    }
    return { stop: false, settled };
  }

  /** Returns true when the item reached a settled state (removed, needs_review or rejected). */
  private async applyResult(it: TransitionItem, r: SyncResultWire | undefined, report: FlushReport): Promise<boolean> {
    if (!r) {
      await this.scheduleRetry(it, { code: 'missing_result', message: 'The server did not return a result for this change.' }, report);
      return false;
    }
    let outcome = r.outcome;
    if (outcome === 'duplicate' && r.conflict) outcome = 'conflict';
    else if (outcome === 'duplicate' && r.error) outcome = 'rejected';
    switch (outcome) {
      case 'applied':
      case 'duplicate': {
        await this.storage.remove(it.id);
        if (r.outcome === 'duplicate') {
          report.duplicates++;
          this.onEvent({ type: 'duplicate', item: it, order: r.order });
        } else {
          report.applied++;
          this.onEvent({ type: 'applied', item: it, order: r.order, noop: r.noop });
        }
        this.onEvent({ type: 'removed', item: it });
        return true;
      }
      case 'conflict': {
        const conflict: SyncConflictInfo = r.conflict ?? {
          id: '',
          reason: 'unknown',
          message: 'The server recorded a conflict for this change.',
          server_status: r.order?.status ?? 'pending',
        };
        await this.storage.update(it.id, { state: 'needs_review', conflict, lastError: null, attempts: it.attempts + 1 });
        report.conflicts++;
        this.onEvent({ type: 'conflict', item: { ...it, state: 'needs_review', conflict }, conflict, order: r.order });
        return true;
      }
      case 'rejected': {
        const e: ItemError = r.error
          ? { code: r.error.code, message: r.error.message }
          : { code: 'rejected', message: 'The server refused this change.' };
        await this.storage.update(it.id, { state: 'rejected', lastError: e, attempts: it.attempts + 1 });
        report.rejected++;
        this.onEvent({ type: 'rejected', item: { ...it, state: 'rejected', lastError: e }, error: e });
        return true;
      }
      case 'retry':
      default: {
        const e: ItemError | null = r.error ? { code: r.error.code, message: r.error.message } : null;
        await this.scheduleRetry(it, e, report);
        return false;
      }
    }
  }

  private async scheduleRetry(it: QueueItem, e: ItemError | null, report: FlushReport): Promise<void> {
    const attempts = it.attempts + 1;
    const delay = backoffDelay(attempts, this.policy, this.random);
    await this.storage.update(it.id, { attempts, nextAttemptAt: this.now() + delay, lastError: e });
    report.retried++;
    this.onEvent({ type: 'retry_scheduled', item: { ...it, attempts, nextAttemptAt: this.now() + delay, lastError: e }, delayMs: delay, error: e });
  }

  /** Returns true when the pass must stop (network or auth failure). */
  private async sendProof(it: ProofItem, report: FlushReport): Promise<boolean> {
    report.sent++;
    try {
      await this.transport.uploadProof(it);
    } catch (err) {
      if (this.onTransportFailure(err, report)) return true;
      const e = toItemError(err);
      await this.storage.update(it.id, { state: 'rejected', lastError: e, attempts: it.attempts + 1 });
      report.rejected++;
      this.onEvent({ type: 'rejected', item: { ...it, state: 'rejected', lastError: e }, error: e });
      return false;
    }
    this.failures = 0;
    this.backoffUntil = 0;
    await this.storage.remove(it.id);
    report.proofsUploaded++;
    this.onEvent({ type: 'proof_uploaded', item: it });
    this.onEvent({ type: 'removed', item: it });
    return false;
  }

  /**
   * The driver reviewed a conflict and adds a note for dispatch. The order is not changed: the
   * server state stands until a dispatcher resolves the conflict. Throws when the server cannot
   * be reached, so the item stays visible.
   */
  async acknowledge(itemId: string, note: string): Promise<void> {
    const it = await this.storage.get(itemId);
    if (!it || it.state !== 'needs_review' || !it.conflict) {
      throw new Error('Only items that need review can be acknowledged.');
    }
    if (it.conflict.id) {
      await this.transport.ackConflict(it.conflict.id, note.trim());
    }
    await this.storage.remove(it.id);
    this.onEvent({ type: 'acknowledged', conflictId: it.conflict.id, item: it });
    this.onEvent({ type: 'removed', item: it });
  }

  /** Acknowledges a conflict known only from the server (for example one raised on another device). */
  async acknowledgeServerConflict(conflictId: string, note: string): Promise<void> {
    await this.transport.ackConflict(conflictId, note.trim());
    for (const it of await this.list()) {
      if (it.conflict?.id === conflictId) {
        await this.storage.remove(it.id);
        this.onEvent({ type: 'removed', item: it });
      }
    }
    this.onEvent({ type: 'acknowledged', conflictId, item: null });
  }

  /** Removes a rejected item after the driver has read the error. The server never applied it. */
  async dismissRejected(itemId: string): Promise<void> {
    const it = await this.storage.get(itemId);
    if (!it || it.state !== 'rejected') {
      throw new Error('Only rejected items can be dismissed.');
    }
    await this.storage.remove(it.id);
    this.onEvent({ type: 'removed', item: it });
  }
}
