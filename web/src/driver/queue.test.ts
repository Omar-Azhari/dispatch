import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import type { SyncResponse, SyncResult } from "../lib/types";
import {
  AuthError,
  Outbox,
  RetryableError,
  backoffMs,
  effectiveStatus,
  nextStatuses,
  openOutbox,
  type Intent,
  type SyncEventBody,
  type Transport,
} from "./queue";

/** In-memory stand-in for POST /driver/sync: idempotent by client_event_id, like the server. */
class FakeServer implements Transport {
  seen = new Map<string, SyncResult>();
  calls: SyncEventBody[][] = [];
  failNext = 0;
  signedOut = false;
  status: Record<string, { status: string; version: number; driver: string }> = {};
  constructor(public driver = "amira") {}

  async sync(_device: string, events: SyncEventBody[]): Promise<SyncResponse> {
    this.calls.push(events);
    if (this.signedOut) throw new AuthError("unauthenticated");
    if (this.failNext > 0) {
      this.failNext--;
      throw new RetryableError("network down");
    }
    const results = events.map((e): SyncResult => {
      const prev = this.seen.get(e.client_event_id);
      if (prev) return { ...prev, outcome: "duplicate" };
      const o = this.status[e.order_id];
      let r: SyncResult;
      if (o.driver !== this.driver) {
        r = {
          client_event_id: e.client_event_id,
          outcome: "conflict",
          conflict: { id: "c1", reason: "reassigned", message: "Reassigned", server_status: o.status as never },
        };
      } else {
        o.status = e.to_status;
        o.version++;
        r = {
          client_event_id: e.client_event_id,
          outcome: "applied",
          order: { id: e.order_id, status: e.to_status, version: o.version } as never,
        };
      }
      this.seen.set(e.client_event_id, r);
      return r;
    });
    const count = (k: string) => results.filter((r) => r.outcome === k).length;
    return {
      results,
      applied: count("applied"),
      duplicates: count("duplicate"),
      conflicts: count("conflict"),
      rejected: 0,
      retry: 0,
      server_time: new Date().toISOString(),
    } as SyncResponse;
  }

  async upload() {}
}

let n = 0;
async function setup(server: FakeServer, online = { value: true }) {
  const db = await openOutbox(`test-${++n}`);
  const box = new Outbox(db, server, () => online.value);
  await box.init();
  return box;
}

function intent(id: string, order: string, to: Intent["to_status"]) {
  return {
    client_event_id: id,
    order_id: order,
    reference: "NS-1",
    to_status: to,
    occurred_at: new Date().toISOString(),
    base_version: 1,
  };
}

describe("offline outbox", () => {
  it("keeps intents while offline and sends them once, in order, on reconnect", async () => {
    const server = new FakeServer();
    server.status.o1 = { status: "assigned", version: 1, driver: "amira" };
    const online = { value: false };
    const box = await setup(server, online);
    await box.enqueue(intent("evt-0001-aaaa", "o1", "en_route"));
    await box.enqueue(intent("evt-0002-aaaa", "o1", "arrived"));
    await box.enqueue(intent("evt-0003-aaaa", "o1", "delivered"));
    await box.flush();
    expect(server.calls).toHaveLength(0);
    expect(box.getSnapshot().intents.map((i) => i.state)).toEqual(["queued", "queued", "queued"]);

    online.value = true;
    await box.flush();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0].map((e) => e.to_status)).toEqual(["en_route", "arrived", "delivered"]);
    expect(box.getSnapshot().intents.every((i) => i.state === "applied")).toBe(true);
    expect(server.status.o1).toMatchObject({ status: "delivered", version: 4 });

    // Flushing again sends nothing; replaying the same batch is answered as duplicates.
    await box.flush();
    expect(server.calls).toHaveLength(1);
    const replay = await box.replayLastBatch();
    expect(replay?.duplicates).toBe(3);
    expect(server.status.o1.version).toBe(4);
  });

  it("retries a failed send with backoff and does not lose the intent", async () => {
    const server = new FakeServer();
    server.status.o1 = { status: "assigned", version: 1, driver: "amira" };
    server.failNext = 1;
    const box = await setup(server);
    await box.enqueue(intent("evt-0004-aaaa", "o1", "en_route"));
    await box.flush();
    const snap = box.getSnapshot();
    expect(snap.intents[0].state).toBe("queued");
    expect(snap.nextRetryAt).not.toBeNull();
    await box.flush();
    expect(box.getSnapshot().intents[0].state).toBe("applied");
    expect(server.calls).toHaveLength(2);
  });

  it("marks a stale action after reassignment as a conflict and lets the driver dismiss it", async () => {
    const server = new FakeServer();
    server.status.o1 = { status: "assigned", version: 2, driver: "ben" };
    const box = await setup(server);
    await box.enqueue(intent("evt-0005-aaaa", "o1", "en_route"));
    await box.flush();
    const i = box.getSnapshot().intents[0];
    expect(i.state).toBe("conflict");
    expect(server.status.o1.status).toBe("assigned");
    await box.dismiss(i.client_event_id);
    expect(box.getSnapshot().intents).toHaveLength(0);
  });

  it("survives a reload: an intent left 'sending' is queued again", async () => {
    const server = new FakeServer();
    server.status.o1 = { status: "assigned", version: 1, driver: "amira" };
    const db = await openOutbox("reload-test");
    await db.put("intents", {
      ...intent("evt-0006-aaaa", "o1", "en_route"),
      state: "sending",
      attempts: 1,
      created_at: 1,
    });
    const box = new Outbox(db, server, () => true);
    await box.init();
    expect(box.getSnapshot().intents[0].state).toBe("queued");
    await box.flush();
    expect(box.getSnapshot().intents[0].state).toBe("applied");
  });

  it("keeps the queue when the session has expired and sends after sign-in", async () => {
    const server = new FakeServer();
    server.status.o1 = { status: "assigned", version: 1, driver: "amira" };
    server.signedOut = true;
    const box = await setup(server);
    await box.enqueue(intent("evt-0008-aaaa", "o1", "en_route"));
    await box.flush();
    expect(box.getSnapshot().intents[0].state).toBe("queued");
    expect(box.getSnapshot().nextRetryAt).toBeNull();
    server.signedOut = false;
    await box.flush();
    expect(box.getSnapshot().intents[0].state).toBe("applied");
  });

  it("does not send while the driver simulates no signal", async () => {
    const server = new FakeServer();
    server.status.o1 = { status: "assigned", version: 1, driver: "amira" };
    const box = await setup(server);
    await box.setPaused(true);
    await box.enqueue(intent("evt-0007-aaaa", "o1", "en_route"));
    await box.flush();
    expect(server.calls).toHaveLength(0);
    await box.setPaused(false);
    await box.flush();
    expect(box.getSnapshot().intents[0].state).toBe("applied");
  });
});

describe("effectiveStatus", () => {
  const base = {
    client_event_id: "x",
    order_id: "o1",
    reference: "NS-1",
    occurred_at: "",
    base_version: 1,
    attempts: 1,
    created_at: 1,
  };
  it("shows unsent intents on top of the server status", () => {
    const intents: Intent[] = [{ ...base, to_status: "en_route", state: "queued" }];
    expect(effectiveStatus({ status: "assigned", version: 1 }, "o1", intents)).toEqual({
      status: "en_route",
      pending: true,
    });
  });
  it("keeps a synced status until the snapshot catches up", () => {
    const intents: Intent[] = [
      {
        ...base,
        to_status: "en_route",
        state: "applied",
        result: { client_event_id: "x", outcome: "applied", order: { status: "en_route", version: 2 } as never },
      },
    ];
    expect(effectiveStatus({ status: "assigned", version: 1 }, "o1", intents)).toEqual({
      status: "en_route",
      pending: false,
    });
    // A newer snapshot wins over the older sync result.
    expect(effectiveStatus({ status: "assigned", version: 3 }, "o1", intents)).toEqual({
      status: "assigned",
      pending: false,
    });
  });
  it("mirrors the server's driver transitions", () => {
    expect(nextStatuses("assigned")).toEqual(["en_route"]);
    expect(nextStatuses("en_route")).toEqual(["arrived", "failed"]);
    expect(nextStatuses("arrived")).toEqual(["delivered", "failed"]);
    expect(nextStatuses("delivered")).toEqual([]);
  });
  it("caps backoff at 60 s with jitter in the upper half", () => {
    expect(backoffMs(0, () => 0)).toBe(500);
    expect(backoffMs(0, () => 1)).toBe(1000);
    expect(backoffMs(20, () => 1)).toBe(60_000);
    expect(backoffMs(20, () => 0)).toBe(30_000);
  });
});
