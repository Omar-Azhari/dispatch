/*
 * Runs the app's pure sync engine (src/core) against a running Dispatch API to show that a queued
 * driver intent is applied once and that replaying the same client_event_id is answered as a
 * duplicate and removed from the queue.
 *
 *   npm run check:live
 *
 * Environment (all optional):
 *   DISPATCH_API            default http://127.0.0.1:8088
 *   DISPATCH_EMAIL          default ben@northside.example (synthetic demo driver)
 *   DISPATCH_PASSWORD       default: the demo seed password from api/internal/seed
 *   DISPATCH_ORDER_REF      default NS-1006
 *
 * Side effects on the server: one sign-in (audited), and ONE forward transition of the chosen
 * order (for example assigned -> en_route). It never resets data and never touches other orders.
 */
import { randomBytes } from 'node:crypto';

import { ApiClient } from '../src/core/apiClient';
import { HttpSyncTransport } from '../src/core/httpTransport';
import { newClientEventId, newDeviceId } from '../src/core/ids';
import { MemoryQueueStorage, type TransitionItem } from '../src/core/queue';
import { SyncEngine, type EngineEvent } from '../src/core/syncEngine';

const BASE = process.env.DISPATCH_API ?? 'http://127.0.0.1:8088';
const EMAIL = process.env.DISPATCH_EMAIL ?? 'ben@northside.example';
const PASSWORD = process.env.DISPATCH_PASSWORD ?? 'dispatch-demo-2026'; // synthetic seed value
const REF = process.env.DISPATCH_ORDER_REF ?? 'NS-1006';

const bytes = (n: number) => new Uint8Array(randomBytes(n));

function log(...args: unknown[]) {
  console.log(...args);
}

async function main(): Promise<number> {
  let token: string | null = null;
  const api = new ApiClient({ baseUrl: BASE, getToken: () => token });
  const login = await api.login(EMAIL, PASSWORD);
  token = login.token ?? null;
  if (!token || login.principal.role !== 'driver') {
    log('FAIL: expected a driver bearer token');
    return 1;
  }
  log(`signed in as ${login.principal.display_name} (${login.principal.role})`);
  try {
    const before = await api.today();
    const order = before.orders.find((o) => o.reference === REF);
    if (!order) {
      log(`FAIL: ${REF} is not on this driver's list`);
      return 1;
    }
    log(`${REF}: status=${order.status} version=${order.version} next=${order.next_statuses.join('|') || '(none)'}; shift=${before.shift?.status ?? 'none'}`);
    const to = order.next_statuses.find((s) => s !== 'failed');
    if (!order.assigned_to_you || !to) {
      log(`SKIP: ${REF} has no forward driver action; nothing was changed`);
      return 2;
    }
    if (before.shift?.status !== 'active') {
      log('SKIP: the driver has no active shift, so the server would answer "retry"; nothing was changed');
      return 2;
    }

    const deviceId = newDeviceId(bytes);
    const transport = new HttpSyncTransport(api, () => {
      throw new Error('proof upload not used in this check');
    });
    const events: string[] = [];
    const onEvent = (e: EngineEvent) => events.push(e.type);

    // 1) Queue and sync the intent.
    const storageA = new MemoryQueueStorage();
    const engineA = new SyncEngine({ storage: storageA, transport, ownerId: login.principal.user_id, deviceId, newId: () => newClientEventId(bytes), onEvent });
    const item = await engineA.enqueueTransition({ orderId: order.id, orderReference: order.reference, toStatus: to, baseVersion: order.version });
    const r1 = await engineA.flush();
    const leftA = await engineA.list();
    log(`first sync:  client_event_id=${item.id} to=${to} -> applied=${r1.applied} duplicates=${r1.duplicates} conflicts=${r1.conflicts} rejected=${r1.rejected} retried=${r1.retried}; queue left=${leftA.length}`);

    // 2) Replay: a second device-side copy of the same intent, as after a lost response.
    const storageB = new MemoryQueueStorage();
    const { seq: _seq, ...copy } = item as TransitionItem;
    void _seq;
    await storageB.insert(copy);
    const engineB = new SyncEngine({ storage: storageB, transport, ownerId: login.principal.user_id, deviceId, newId: () => newClientEventId(bytes), onEvent });
    const r2 = await engineB.flush();
    const leftB = await engineB.list();
    log(`replay sync: client_event_id=${item.id} -> applied=${r2.applied} duplicates=${r2.duplicates}; queue left=${leftB.length}`);

    const after = await api.today();
    const o2 = after.orders.find((o) => o.id === order.id);
    log(`${REF} on server now: status=${o2?.status} version=${o2?.version}`);
    log(`engine events: ${events.join(', ')}`);

    const ok = r1.applied === 1 && leftA.length === 0 && r2.duplicates === 1 && r2.applied === 0 && leftB.length === 0 && o2?.status === to && o2?.version === order.version + 1;
    log(ok ? 'PASS: applied once, replay answered as duplicate and removed from the queue' : 'FAIL: unexpected outcome (see above)');
    return ok ? 0 : 1;
  } finally {
    await api.logout().catch(() => {});
    log('signed out');
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error('ERROR', err instanceof Error ? `${err.name}: ${err.message}` : err);
    process.exit(1);
  },
);
