/*
 * Connects the app's RealtimeClient (src/core/realtime.ts) to a running Dispatch API with Node's
 * built-in WebSocket and checks the hello/welcome handshake, the app-level ping/pong and resuming
 * from an older cursor. Read-only apart from one audited sign-in.
 *
 *   npm run check:live-realtime
 */
import { ApiClient } from '../src/core/apiClient';
import { RealtimeClient, type SocketLike } from '../src/core/realtime';
import type { WelcomeMessage } from '../src/core/types';

const BASE = process.env.DISPATCH_API ?? 'http://127.0.0.1:8088';
const EMAIL = process.env.DISPATCH_EMAIL ?? 'ben@northside.example';
const PASSWORD = process.env.DISPATCH_PASSWORD ?? 'dispatch-demo-2026'; // synthetic seed value

// Node's WebSocket (undici) accepts non-standard headers in its options object.
const NodeWS = (globalThis as unknown as { WebSocket: new (url: string, opts: unknown) => SocketLike }).WebSocket;

function connectOnce(api: ApiClient, token: string, since: number | null, wantPong: boolean): Promise<{ welcome: WelcomeMessage; events: number; pong: boolean }> {
  return new Promise((resolve, reject) => {
    let cursor = since;
    let welcome: WelcomeMessage | null = null;
    let events = 0;
    const client = new RealtimeClient({
      url: api.realtimeUrl(),
      token,
      socketFactory: (url, tok) => new NodeWS(url, { headers: { Authorization: `Bearer ${tok}` } }),
      loadCursor: () => cursor,
      saveCursor: (n) => {
        cursor = n;
      },
      onWelcome: (w) => {
        welcome = w;
        if (!wantPong) setTimeout(() => finish(false), 1500);
      },
      onEvent: (e) => {
        if (e.type === 'pong') return;
        events++;
      },
      onState: (s) => {
        if (s === 'reconnecting' && !welcome) {
          client.stop();
          reject(new Error('socket closed before welcome'));
        }
      },
      onPong: () => {
        if (wantPong) setTimeout(() => finish(true), 10);
      },
      pingIntervalMs: wantPong ? 500 : 60_000,
      pongTimeoutMs: 3_000,
    });
    const finish = (pong: boolean) => {
      client.stop();
      if (welcome) resolve({ welcome, events, pong });
      else reject(new Error('no welcome'));
    };
    client.start();
    setTimeout(() => finish(false), 8_000);
  });
}

async function main(): Promise<number> {
  if (!NodeWS) {
    console.log('SKIP: this Node version has no global WebSocket');
    return 2;
  }
  let token: string | null = null;
  const api = new ApiClient({ baseUrl: BASE, getToken: () => token });
  const login = await api.login(EMAIL, PASSWORD);
  token = login.token ?? null;
  if (!token) return 1;
  try {
    const fresh = await connectOnce(api, token, null, true);
    console.log(`hello since=null -> welcome resume=${fresh.welcome.resume} head_seq=${fresh.welcome.head_seq} role=${fresh.welcome.role}; pong received=${fresh.pong}`);
    const head = fresh.welcome.head_seq;
    // No gap: the server replays nothing and confirms the cursor.
    const same = await connectOnce(api, token, head, false);
    console.log(`hello since=${head} -> welcome resume=${same.welcome.resume} replayed=${same.welcome.replayed}; events delivered=${same.events}`);
    // A cursor from another database (ahead of head): the server must ask for a resync.
    const ahead = await connectOnce(api, token, head + 100_000, false);
    console.log(`hello since=${head + 100_000} -> welcome resume=${ahead.welcome.resume} head_seq=${ahead.welcome.head_seq}`);
    // An older cursor: replayed (with only this driver's events) or resync_required if pruned.
    const older = await connectOnce(api, token, Math.max(0, head - 5), false);
    console.log(`hello since=${Math.max(0, head - 5)} -> welcome resume=${older.welcome.resume} replayed=${older.welcome.replayed}; events delivered=${older.events}`);
    const ok =
      fresh.welcome.resume === 'fresh' &&
      fresh.pong &&
      same.welcome.resume === 'replayed' &&
      same.welcome.replayed === 0 &&
      ahead.welcome.resume === 'resync_required' &&
      (older.welcome.resume === 'resync_required' || older.events === older.welcome.replayed);
    console.log(ok ? 'PASS: handshake, ping/pong, resume and resync behave as the client expects' : 'FAIL: unexpected realtime behaviour');
    return ok ? 0 : 1;
  } finally {
    await api.logout().catch(() => {});
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error('ERROR', err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
