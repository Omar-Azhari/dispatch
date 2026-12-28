import { describe, expect, it } from '@jest/globals';

import { ApiError } from '../apiClient';
import { MemoryQueueStorage } from '../queue';
import { SyncEngine, type EngineEvent } from '../syncEngine';
import { Clock, FakeServer, idSequence } from './fakeServer';

const POLICY = { baseMs: 2_000, factor: 2, maxMs: 60_000 };

function setup(opts: { random?: () => number } = {}) {
  const server = new FakeServer();
  const storage = new MemoryQueueStorage();
  const clock = new Clock();
  const events: EngineEvent[] = [];
  const engine = new SyncEngine({
    storage,
    transport: server,
    ownerId: 'user-ben',
    deviceId: 'dev_test_device_01',
    newId: idSequence(),
    now: clock.now,
    random: opts.random ?? (() => 0.5),
    backoff: POLICY,
    onEvent: (e) => events.push(e),
  });
  return { server, storage, clock, engine, events };
}

const intent = (orderId: string, toStatus: 'en_route' | 'arrived' | 'delivered' | 'failed', extra = {}) => ({
  orderId,
  orderReference: `NS-${orderId}`,
  toStatus,
  baseVersion: 1,
  ...extra,
});

describe('enqueue', () => {
  it('stamps a URL-safe client_event_id and occurred_at at the moment of the tap', async () => {
    const { engine, clock } = setup();
    const item = await engine.enqueueTransition(intent('A', 'en_route'));
    expect(item.id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(item.occurredAt).toBe(new Date(clock.t).toISOString());
    expect(item.state).toBe('pending');
  });

  it('refuses a failed attempt with reason "other" and no note, like the server', async () => {
    const { engine } = setup();
    await expect(engine.enqueueTransition(intent('A', 'failed', { reason: 'other', note: '  ' }))).rejects.toThrow(
      'Add a note when the reason is Other.',
    );
    await expect(engine.enqueueTransition(intent('A', 'failed', { reason: 'nope' }))).rejects.toThrow('Choose why');
    expect(await engine.list()).toHaveLength(0);
  });
});

describe('ordering', () => {
  it('syncs in queue order and never sends a later intent for an order before the earlier one is applied', async () => {
    const { engine, server } = setup();
    server.statuses.set('A', 'assigned');
    server.statuses.set('B', 'assigned');
    await engine.enqueueTransition(intent('A', 'en_route'));
    await engine.enqueueTransition(intent('A', 'arrived'));
    await engine.enqueueTransition(intent('B', 'en_route'));
    await engine.enqueueTransition(intent('A', 'delivered'));

    const report = await engine.flush();

    expect(server.syncCalls.map((c) => c.events.map((e) => `${e.order_id}:${e.to_status}`))).toEqual([
      ['A:en_route', 'B:en_route'],
      ['A:arrived'],
      ['A:delivered'],
    ]);
    expect(server.syncCalls[0].device_id).toBe('dev_test_device_01');
    expect(server.syncCalls[0].source).toBe('driver_app');
    expect(report.applied).toBe(4);
    expect(server.statuses.get('A')).toBe('delivered');
    expect(await engine.list()).toHaveLength(0);
  });

  it('keeps an order blocked behind its own retrying intent while other orders proceed', async () => {
    const { engine, server, clock } = setup();
    server.statuses.set('A', 'assigned');
    server.statuses.set('B', 'assigned');
    server.shiftActive = false;
    await engine.enqueueTransition(intent('A', 'en_route'));
    await engine.enqueueTransition(intent('A', 'arrived'));
    await engine.flush();
    // A:arrived must not have been sent: on the server it would be judged against "assigned".
    expect(server.syncCalls.flatMap((c) => c.events.map((e) => e.to_status))).toEqual(['en_route']);

    server.shiftActive = true;
    await engine.enqueueTransition(intent('B', 'en_route'));
    await engine.flush();
    expect(server.statuses.get('B')).toBe('en_route');
    expect(server.statuses.get('A')).toBe('assigned'); // still waiting for its retry time

    clock.advance(60_000);
    await engine.flush();
    expect(server.statuses.get('A')).toBe('arrived');
    expect(await engine.list()).toHaveLength(0);
  });
});

describe('idempotent replay', () => {
  it('removes the item when the server answers duplicate', async () => {
    const { engine, server, events } = setup();
    server.statuses.set('A', 'assigned');
    const item = await engine.enqueueTransition(intent('A', 'en_route'));
    server.stored.set(item.id, { client_event_id: item.id, outcome: 'applied' });

    const report = await engine.flush();

    expect(report.duplicates).toBe(1);
    expect(await engine.list()).toHaveLength(0);
    expect(events.some((e) => e.type === 'duplicate' && e.item.id === item.id)).toBe(true);
  });

  it('applies exactly once when the response to an applied batch is lost and the batch is resent', async () => {
    const { engine, server, clock } = setup();
    server.statuses.set('A', 'assigned');
    const item = await engine.enqueueTransition(intent('A', 'en_route'));
    server.loseNextResponse = true;

    const first = await engine.flush();
    expect(first.stoppedBy).toBe('network');
    expect(await engine.list()).toHaveLength(1); // the device does not know it was applied

    clock.advance(10_000);
    const second = await engine.flush();
    expect(second.duplicates).toBe(1);
    expect(await engine.list()).toHaveLength(0);
    expect(server.syncCalls).toHaveLength(2);
    expect(server.syncCalls[1].events[0].client_event_id).toBe(item.id); // same id on replay
    expect(server.statuses.get('A')).toBe('en_route');
  });

  it('treats a replayed conflict as a conflict, so the review item is not lost', async () => {
    const { engine, server } = setup();
    server.statuses.set('A', 'assigned');
    const item = await engine.enqueueTransition(intent('A', 'en_route'));
    server.stored.set(item.id, {
      client_event_id: item.id,
      outcome: 'conflict',
      conflict: { id: 'c9', reason: 'cancelled', message: 'NS-A was cancelled by dispatch.', server_status: 'cancelled' },
    });
    await engine.flush();
    const [kept] = await engine.list();
    expect(kept.state).toBe('needs_review');
    expect(kept.conflict?.message).toBe('NS-A was cancelled by dispatch.');
  });
});

describe('conflicts', () => {
  it('keeps a conflicting intent as needs_review with the server message and never resends it', async () => {
    const { engine, server, events, clock } = setup();
    server.statuses.set('A', 'en_route');
    server.cancelled.add('A');
    await engine.enqueueTransition(intent('A', 'arrived'));

    const report = await engine.flush();
    expect(report.conflicts).toBe(1);
    const [kept] = await engine.list();
    expect(kept.state).toBe('needs_review');
    expect(kept.conflict).toMatchObject({ id: 'c1', reason: 'cancelled', server_status: 'en_route' });
    expect(events.find((e) => e.type === 'conflict')).toBeTruthy();

    clock.advance(10 * 60_000);
    await engine.flush();
    expect(server.syncCalls).toHaveLength(1);
    // The server state was not touched by the device.
    expect(server.statuses.get('A')).toBe('en_route');
  });

  it('does not block later intents for the same order behind a settled conflict', async () => {
    const { engine, server } = setup();
    server.statuses.set('A', 'assigned');
    server.cancelled.add('A');
    await engine.enqueueTransition(intent('A', 'en_route'));
    await engine.enqueueTransition(intent('A', 'arrived'));
    await engine.flush();
    const items = await engine.list();
    expect(items.map((i) => i.state)).toEqual(['needs_review', 'needs_review']);
  });

  it('acknowledges with a note through the ack endpoint and then removes the item', async () => {
    const { engine, server } = setup();
    server.statuses.set('A', 'assigned');
    server.cancelled.add('A');
    const item = await engine.enqueueTransition(intent('A', 'en_route'));
    await engine.flush();

    await engine.acknowledge(item.id, '  Parcel still in the van  ');
    expect(server.acks).toEqual([{ id: 'c1', note: 'Parcel still in the van' }]);
    expect(await engine.list()).toHaveLength(0);
  });

  it('keeps the review item when the acknowledgement cannot reach the server', async () => {
    const { engine, server } = setup();
    server.statuses.set('A', 'assigned');
    server.cancelled.add('A');
    const item = await engine.enqueueTransition(intent('A', 'en_route'));
    await engine.flush();
    server.offline = true;
    await expect(engine.acknowledge(item.id, 'ok')).rejects.toThrow();
    expect((await engine.list())[0].state).toBe('needs_review');
  });
});

describe('retry and backoff', () => {
  it('backs off exponentially with jitter on retry outcomes', async () => {
    const { engine, server, clock, events } = setup({ random: () => 0 });
    server.statuses.set('A', 'assigned');
    server.shiftActive = false;
    const item = await engine.enqueueTransition(intent('A', 'en_route'));

    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      await engine.flush();
      const stored = (await engine.list())[0];
      delays.push(stored.nextAttemptAt - clock.t);
      // Not resent before its retry time.
      const calls = server.syncCalls.length;
      clock.advance(stored.nextAttemptAt - clock.t - 1);
      await engine.flush();
      expect(server.syncCalls.length).toBe(calls);
      clock.advance(1);
    }
    // random() = 0 gives the lower bound d/2: 1 s, 2 s, 4 s, 8 s for base 2 s.
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);
    const last = events.filter((e) => e.type === 'retry_scheduled').pop();
    expect(last && last.type === 'retry_scheduled' && last.error?.code).toBe('no_active_shift');

    server.shiftActive = true;
    await engine.flush();
    expect(await engine.list()).toHaveLength(0);
    expect(server.syncCalls.at(-1)?.events[0].client_event_id).toBe(item.id);
  });

  it('caps the delay and keeps jitter inside [d/2, d]', async () => {
    const { engine, server, clock } = setup({ random: () => 0.999 });
    server.statuses.set('A', 'assigned');
    server.shiftActive = false;
    await engine.enqueueTransition(intent('A', 'en_route'));
    let lastDelay = 0;
    for (let i = 0; i < 10; i++) {
      await engine.flush();
      const stored = (await engine.list())[0];
      lastDelay = stored.nextAttemptAt - clock.t;
      clock.advance(lastDelay);
    }
    expect(lastDelay).toBeLessThanOrEqual(60_000);
    expect(lastDelay).toBeGreaterThan(59_000);
  });

  it('stops the pass on a network error, backs off the engine and keeps every item pending', async () => {
    const { engine, server, clock } = setup({ random: () => 0 });
    server.statuses.set('A', 'assigned');
    server.offline = true;
    await engine.enqueueTransition(intent('A', 'en_route'));
    await engine.enqueueProof({ orderId: 'B', orderReference: 'NS-B', fileUri: 'file:///p.jpg', mimeType: 'image/jpeg', sizeBytes: 1000 });

    const r1 = await engine.flush();
    expect(r1.stoppedBy).toBe('network');
    expect(engine.engineBackoffUntil).toBe(clock.t + 1_000);
    expect((await engine.list()).every((i) => i.state === 'pending' && i.attempts === 0)).toBe(true);

    server.offline = false;
    const r2 = await engine.flush(); // still inside the backoff window
    expect(r2.sent).toBe(0);

    const r3 = await engine.flush({ force: true }); // e.g. the network came back
    expect(r3.applied).toBe(1);
    expect(r3.proofsUploaded).toBe(1);
    expect(await engine.list()).toHaveLength(0);
  });

  it('treats 503 and 429 like network errors', async () => {
    const { engine, server } = setup();
    server.statuses.set('A', 'assigned');
    server.sync = async () => {
      throw new ApiError(503, { code: 'unavailable', message: 'down' });
    };
    await engine.enqueueTransition(intent('A', 'en_route'));
    const r = await engine.flush();
    expect(r.stoppedBy).toBe('network');
    expect((await engine.list())[0].state).toBe('pending');
  });
});

describe('rejected', () => {
  it('keeps a rejected intent with the server error until the driver dismisses it', async () => {
    const { engine, server, events } = setup();
    // Order unknown to the server: rejected not_found.
    const item = await engine.enqueueTransition(intent('Z', 'en_route'));
    const r = await engine.flush();
    expect(r.rejected).toBe(1);
    const [kept] = await engine.list();
    expect(kept.state).toBe('rejected');
    expect(kept.lastError).toEqual({ code: 'not_found', message: 'order not found' });
    expect(events.some((e) => e.type === 'rejected')).toBe(true);

    await engine.flush();
    expect(server.syncCalls).toHaveLength(1); // not resent

    await engine.dismissRejected(item.id);
    expect(await engine.list()).toHaveLength(0);
  });

  it('marks the batch rejected when the whole request is refused with a 4xx', async () => {
    const { engine, server } = setup();
    server.sync = async () => {
      throw new ApiError(400, { code: 'invalid_json', message: 'Request body is not valid JSON for this endpoint' });
    };
    await engine.enqueueTransition(intent('A', 'en_route'));
    await engine.flush();
    expect((await engine.list())[0]).toMatchObject({ state: 'rejected', lastError: { code: 'invalid_json' } });
  });

  it('stops without dropping anything when the session has expired (401)', async () => {
    const { engine, server } = setup();
    server.sync = async () => {
      throw new ApiError(401, { code: 'unauthenticated', message: 'Sign in to continue.' });
    };
    await engine.enqueueTransition(intent('A', 'en_route'));
    const r = await engine.flush();
    expect(r.stoppedBy).toBe('auth');
    expect(engine.isAuthBlocked).toBe(true);
    expect((await engine.list())[0].state).toBe('pending');
  });
});

describe('proof uploads', () => {
  it('waits for the earlier transition of the same order, then uploads idempotently by client_event_id', async () => {
    const { engine, server } = setup();
    server.statuses.set('A', 'en_route');
    await engine.enqueueTransition(intent('A', 'arrived'));
    const proof = await engine.enqueueProof({ orderId: 'A', orderReference: 'NS-A', fileUri: 'file:///p.jpg', mimeType: 'image/jpeg', sizeBytes: 1000 });

    let sawProofBeforeArrived = false;
    const originalUpload = server.uploadProof.bind(server);
    server.uploadProof = async (it) => {
      if (server.statuses.get('A') !== 'arrived') sawProofBeforeArrived = true;
      return originalUpload(it);
    };
    await engine.flush();

    expect(sawProofBeforeArrived).toBe(false);
    expect(server.proofCalls).toEqual([proof.id]);
    expect(await engine.list()).toHaveLength(0);
  });

  it('marks a proof rejected when the server refuses it (for example 409 invalid_state)', async () => {
    const { engine, server } = setup();
    server.proofError = new ApiError(409, { code: 'invalid_state', message: 'Attach proof once you have arrived at the stop.' });
    await engine.enqueueProof({ orderId: 'A', orderReference: 'NS-A', fileUri: 'file:///p.jpg', mimeType: 'image/jpeg', sizeBytes: 1000 });
    await engine.flush();
    expect((await engine.list())[0]).toMatchObject({ state: 'rejected', lastError: { code: 'invalid_state' } });
  });
});

describe('concurrency', () => {
  it('shares one run between concurrent flush calls', async () => {
    const { engine, server } = setup();
    server.statuses.set('A', 'assigned');
    await engine.enqueueTransition(intent('A', 'en_route'));
    const [a, b] = await Promise.all([engine.flush(), engine.flush()]);
    expect(a).toBe(b);
    expect(server.syncCalls).toHaveLength(1);
  });
});

describe('forbidden', () => {
  it('backs off instead of retrying in a tight loop when the server answers 403', async () => {
    const { engine, server, clock } = setup({ random: () => 0 });
    let calls = 0;
    server.sync = async () => {
      calls++;
      throw new ApiError(403, { code: 'forbidden', message: 'Your role (viewer) cannot use this endpoint.' });
    };
    await engine.enqueueTransition(intent('A', 'en_route'));
    const r = await engine.flush();
    expect(r.stoppedBy).toBe('forbidden');
    expect(await engine.nextWakeAt()).toBe(clock.t + 1_000);
    await engine.flush();
    expect(calls).toBe(1);
    expect((await engine.list())[0].state).toBe('pending');
  });
});
