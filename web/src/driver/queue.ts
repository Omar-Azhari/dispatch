import { openDB, type IDBPDatabase } from "idb";
import type { OrderStatus, SyncResponse, SyncResult } from "../lib/types";

// The driver's offline outbox. Every action the driver takes becomes an intent with a
// client-generated event id, is written to IndexedDB before anything else happens, and is sent
// to POST /api/v1/driver/sync in order. The server is idempotent by client_event_id, so a batch
// that is sent twice (lost response, reload mid-request, a second tab) is applied once and the
// repeat comes back as "duplicate". Intents the server cannot apply come back as "conflict" or
// "rejected" and stay visible to the driver; nothing is silently dropped.

export type IntentState = "queued" | "sending" | "applied" | "duplicate" | "conflict" | "rejected";

export interface Intent {
  client_event_id: string;
  order_id: string;
  reference: string;
  to_status: OrderStatus;
  reason?: string;
  note?: string;
  confirmation?: { method: string; name?: string };
  occurred_at: string;
  base_version: number;
  state: IntentState;
  attempts: number;
  created_at: number;
  settled_at?: number;
  last_error?: string;
  result?: SyncResult;
}

export type ProofState = "queued" | "sending" | "uploaded" | "rejected";

export interface ProofJob {
  client_event_id: string;
  order_id: string;
  reference: string;
  kind: "photo" | "signature";
  blob: Blob;
  file_name: string;
  state: ProofState;
  attempts: number;
  created_at: number;
  last_error?: string;
}

export interface Transport {
  sync(deviceId: string, events: SyncEventBody[]): Promise<SyncResponse>;
  upload(job: ProofJob): Promise<void>;
}

export interface SyncEventBody {
  client_event_id: string;
  order_id: string;
  to_status: OrderStatus;
  reason?: string;
  note?: string;
  occurred_at: string;
  base_version: number;
  confirmation?: { method: string; name?: string };
}

/** Thrown by a transport for failures worth retrying (network, timeout, 5xx, 429). */
export class RetryableError extends Error {}

/**
 * Thrown by a transport when the session is no longer valid (401). Nothing is sent until the
 * driver signs in again; the queue is kept, because the actions are still valid.
 */
export class AuthError extends Error {}

export interface Snapshot {
  intents: Intent[];
  proofs: ProofJob[];
  syncing: boolean;
  paused: boolean;
  nextRetryAt: number | null;
  lastSyncAt: number | null;
  lastError: string | null;
}

const BATCH = 100;
const SETTLED_KEEP_MS = 24 * 3600_000;

export function newEventId() {
  return crypto.randomUUID();
}

export function backoffMs(attempt: number, rand = Math.random) {
  const base = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
  return Math.round(base / 2 + rand() * (base / 2));
}

type Schema = {
  intents: { key: string; value: Intent };
  proofs: { key: string; value: ProofJob };
  meta: { key: string; value: string };
};

export async function openOutbox(userId: string): Promise<IDBPDatabase<Schema>> {
  return openDB<Schema>(`dispatch-driver-${userId}`, 1, {
    upgrade(db) {
      db.createObjectStore("intents", { keyPath: "client_event_id" });
      db.createObjectStore("proofs", { keyPath: "client_event_id" });
      db.createObjectStore("meta");
    },
  });
}

export class Outbox {
  private db: IDBPDatabase<Schema>;
  private transport: Transport;
  private online: () => boolean;
  private listeners = new Set<() => void>();
  private snap: Snapshot = {
    intents: [],
    proofs: [],
    syncing: false,
    paused: false,
    nextRetryAt: null,
    lastSyncAt: null,
    lastError: null,
  };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private running: Promise<void> | null = null;
  private lastBatch: SyncEventBody[] = [];
  deviceId = "";

  constructor(db: IDBPDatabase<Schema>, transport: Transport, online: () => boolean = () => navigator.onLine) {
    this.db = db;
    this.transport = transport;
    this.online = online;
  }

  async init() {
    let id = await this.db.get("meta", "device_id");
    if (!id) {
      id = newEventId();
      await this.db.put("meta", id, "device_id");
    }
    this.deviceId = id;
    this.snap.paused = (await this.db.get("meta", "paused")) === "1";
    // An intent left "sending" by a crash or reload is resent; the server deduplicates it.
    const now = Date.now();
    for (const i of await this.db.getAll("intents")) {
      if (i.state === "sending") await this.db.put("intents", { ...i, state: "queued" });
      else if (
        i.settled_at &&
        now - i.settled_at > SETTLED_KEEP_MS &&
        (i.state === "applied" || i.state === "duplicate")
      )
        await this.db.delete("intents", i.client_event_id);
    }
    for (const p of await this.db.getAll("proofs")) {
      if (p.state === "sending") await this.db.put("proofs", { ...p, state: "queued" });
    }
    await this.reload();
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getSnapshot = () => this.snap;

  private async reload(patch: Partial<Snapshot> = {}) {
    const intents = (await this.db.getAll("intents")).sort((a, b) => a.created_at - b.created_at);
    const proofs = (await this.db.getAll("proofs")).sort((a, b) => a.created_at - b.created_at);
    this.snap = { ...this.snap, ...patch, intents, proofs };
    this.listeners.forEach((l) => l());
  }

  // created_at orders the queue, so it must be strictly increasing even within one millisecond.
  private lastCreated = 0;
  private nextCreated() {
    this.lastCreated = Math.max(Date.now(), this.lastCreated + 1);
    return this.lastCreated;
  }

  async enqueue(i: Omit<Intent, "state" | "attempts" | "created_at">) {
    const rec: Intent = { ...i, state: "queued", attempts: 0, created_at: this.nextCreated() };
    await this.db.put("intents", rec);
    await this.reload();
    void this.flush();
    return rec;
  }

  async enqueueProof(p: Omit<ProofJob, "state" | "attempts" | "created_at">) {
    await this.db.put("proofs", { ...p, state: "queued", attempts: 0, created_at: this.nextCreated() });
    await this.reload();
    void this.flush();
  }

  async setPaused(paused: boolean) {
    await this.db.put("meta", paused ? "1" : "0", "paused");
    await this.reload({ paused });
    if (!paused) {
      this.attempt = 0;
      void this.flush();
    }
  }

  /** Remove a settled conflict or rejection from the device once the driver has seen it. */
  async dismiss(clientEventId: string) {
    const i = await this.db.get("intents", clientEventId);
    if (i && (i.state === "conflict" || i.state === "rejected")) await this.db.delete("intents", clientEventId);
    await this.reload();
  }

  /** Demo aid: send the last batch again, byte for byte, to show the server answers "duplicate". */
  async replayLastBatch(): Promise<SyncResponse | null> {
    if (!this.lastBatch.length) return null;
    return this.transport.sync(this.deviceId, this.lastBatch);
  }

  canReplay() {
    return this.lastBatch.length > 0;
  }

  /** Send everything queued. Safe to call often; concurrent calls share one run. */
  flush(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    const wait = backoffMs(this.attempt);
    this.attempt++;
    const at = Date.now() + wait;
    this.snap = { ...this.snap, nextRetryAt: at };
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, wait);
  }

  private async run() {
    if (this.snap.paused || !this.online()) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.reload({ syncing: true, nextRetryAt: null });
    try {
      for (;;) {
        const queued = (await this.db.getAll("intents"))
          .filter((i) => i.state === "queued")
          .sort((a, b) => a.created_at - b.created_at);
        if (!queued.length) break;
        const batch = queued.slice(0, BATCH);
        for (const i of batch) await this.db.put("intents", { ...i, state: "sending", attempts: i.attempts + 1 });
        const body: SyncEventBody[] = batch.map((i) => ({
          client_event_id: i.client_event_id,
          order_id: i.order_id,
          to_status: i.to_status,
          reason: i.reason,
          note: i.note,
          occurred_at: i.occurred_at,
          base_version: i.base_version,
          confirmation: i.confirmation,
        }));
        let res: SyncResponse;
        try {
          res = await this.transport.sync(this.deviceId, body);
        } catch (e) {
          for (const i of batch)
            await this.db.put("intents", {
              ...i,
              state: "queued",
              attempts: i.attempts + 1,
              last_error: (e as Error).message,
            });
          if (e instanceof RetryableError) {
            await this.reload({ lastError: (e as Error).message });
            this.schedule();
            return;
          }
          if (e instanceof AuthError) {
            await this.reload({ lastError: "Signed out. Sign in again to send your updates." });
            return;
          }
          // A non-retryable batch error (bad request) would never succeed: mark the batch rejected.
          for (const i of batch)
            await this.db.put("intents", {
              ...i,
              state: "rejected",
              attempts: i.attempts + 1,
              settled_at: Date.now(),
              last_error: (e as Error).message,
            });
          await this.reload({ lastError: (e as Error).message });
          continue;
        }
        this.lastBatch = body;
        let retry = false;
        const byId = new Map(res.results.map((r) => [r.client_event_id, r]));
        for (const i of batch) {
          const r = byId.get(i.client_event_id);
          const base = { ...i, attempts: i.attempts + 1, result: r };
          if (!r || r.outcome === "retry") {
            retry = true;
            await this.db.put("intents", {
              ...base,
              state: "queued",
              last_error: r?.error?.message ?? "Server asked to retry.",
            });
          } else {
            const state: IntentState = r.outcome;
            await this.db.put("intents", {
              ...base,
              state,
              settled_at: Date.now(),
              last_error: r.error?.message ?? r.conflict?.message,
            });
          }
        }
        this.attempt = 0;
        await this.reload({ lastSyncAt: Date.now(), lastError: null });
        if (retry) {
          this.schedule();
          return;
        }
      }
      await this.uploadProofs();
    } finally {
      await this.reload({ syncing: false });
    }
  }

  private async uploadProofs() {
    const jobs = (await this.db.getAll("proofs"))
      .filter((p) => p.state === "queued")
      .sort((a, b) => a.created_at - b.created_at);
    for (const p of jobs) {
      await this.db.put("proofs", { ...p, state: "sending", attempts: p.attempts + 1 });
      try {
        await this.transport.upload(p);
        // The blob is no longer needed once the server has it.
        await this.db.put("proofs", { ...p, state: "uploaded", attempts: p.attempts + 1, blob: new Blob() });
      } catch (e) {
        if (e instanceof RetryableError || e instanceof AuthError) {
          await this.db.put("proofs", {
            ...p,
            state: "queued",
            attempts: p.attempts + 1,
            last_error: (e as Error).message,
          });
          await this.reload({ lastError: (e as Error).message });
          if (e instanceof RetryableError) this.schedule();
          return;
        }
        await this.db.put("proofs", {
          ...p,
          state: "rejected",
          attempts: p.attempts + 1,
          last_error: (e as Error).message,
        });
      }
      await this.reload();
    }
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.listeners.clear();
    this.db.close();
  }
}

/** Status the driver should see: the server's, then any of their own actions still waiting. */
/**
 * The status to show for an order: the newest server view (the snapshot, or an order returned by
 * a sync that settled after the snapshot was taken), with this device's unsent intents on top.
 * Without the second source a stop would fall back to its old status between a successful sync
 * and the next snapshot, and offer the same action again.
 */
export function effectiveStatus(
  server: { status: OrderStatus; version: number },
  orderId: string,
  intents: Intent[],
): { status: OrderStatus; pending: boolean } {
  let status = server.status;
  let version = server.version;
  for (const i of intents) {
    const o = i.result?.order;
    if (i.order_id === orderId && o && o.version > version) {
      status = o.status;
      version = o.version;
    }
  }
  const mine = intents.filter((i) => i.order_id === orderId && (i.state === "queued" || i.state === "sending"));
  if (!mine.length) return { status, pending: false };
  return { status: mine[mine.length - 1]!.to_status, pending: true };
}

/** The transitions a driver can make, mirroring domain.driverTransitions on the server. */
export function nextStatuses(s: OrderStatus): OrderStatus[] {
  switch (s) {
    case "assigned":
      return ["en_route"];
    case "en_route":
      return ["arrived", "failed"];
    case "arrived":
      return ["delivered", "failed"];
    default:
      return [];
  }
}
