import { describe, expect, it } from '@jest/globals';

import { RealtimeClient, type RealtimeState, type SocketLike, type Timers } from '../realtime';
import type { RealtimeEvent, WelcomeMessage } from '../types';

class FakeSocket implements SocketLike {
  sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
  constructor(public url: string, public token: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  // test helpers
  open() {
    this.onopen?.();
  }
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code = 1006) {
    this.onclose?.({ code });
  }
}

class FakeTimers implements Timers {
  now = 0;
  private seq = 0;
  private tasks = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.now + ms, fn });
    return id;
  };
  clearTimeout = (h: unknown) => {
    this.tasks.delete(h as number);
  };
  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.tasks) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.tasks.delete(next[0]);
      this.now = next[1].at;
      next[1].fn();
    }
    this.now = end;
  }
}

function setup(initialCursor: number | null = null) {
  const sockets: FakeSocket[] = [];
  const timers = new FakeTimers();
  let cursor = initialCursor;
  const events: RealtimeEvent[] = [];
  const welcomes: WelcomeMessage[] = [];
  const states: { s: RealtimeState; retryInMs: number | null }[] = [];
  const client = new RealtimeClient({
    url: 'ws://127.0.0.1:8088/api/v1/realtime',
    token: 'tok',
    socketFactory: (url, token) => {
      const s = new FakeSocket(url, token);
      sockets.push(s);
      return s;
    },
    loadCursor: () => cursor,
    saveCursor: (n) => {
      cursor = n;
    },
    onEvent: (e) => events.push(e),
    onWelcome: (w) => welcomes.push(w),
    onState: (s, info) => states.push({ s, retryInMs: info.retryInMs }),
    timers,
    random: () => 0,
  });
  return { client, sockets, timers, events, welcomes, states, cursor: () => cursor };
}

const welcome = (resume: WelcomeMessage['resume'], head: number, replayed = 0): WelcomeMessage => ({
  type: 'welcome', resume, head_seq: head, replayed, role: 'driver', server_time: '', client_id: 'x',
});

describe('RealtimeClient', () => {
  it('sends hello with the stored cursor as soon as the socket opens', () => {
    const t = setup(41);
    t.client.start();
    t.sockets[0].open();
    expect(t.sockets[0].sent[0]).toEqual({ type: 'hello', since: 41 });
  });

  it('sends since:null on first connect and adopts head_seq from a fresh welcome', () => {
    const t = setup(null);
    t.client.start();
    t.sockets[0].open();
    expect(t.sockets[0].sent[0]).toEqual({ type: 'hello', since: null });
    t.sockets[0].receive(welcome('fresh', 120));
    expect(t.cursor()).toBe(120);
    expect(t.client.currentState).toBe('live');
  });

  it('advances the cursor to head only after all replayed events arrived', () => {
    const t = setup(10);
    t.client.start();
    t.sockets[0].open();
    t.sockets[0].receive(welcome('replayed', 50, 2));
    expect(t.cursor()).toBe(10);
    t.sockets[0].receive({ type: 'order.updated', seq: 12, data: {} });
    expect(t.cursor()).toBe(12);
    t.sockets[0].receive({ type: 'conflict.opened', seq: 30, data: {} });
    expect(t.cursor()).toBe(50);
    expect(t.events.map((e) => e.type)).toEqual(['order.updated', 'conflict.opened']);
  });

  it('jumps to head on resync_required and reports it so the app refetches', () => {
    const t = setup(5);
    t.client.start();
    t.sockets[0].open();
    t.sockets[0].receive(welcome('resync_required', 9000));
    expect(t.cursor()).toBe(9000);
    expect(t.welcomes[0].resume).toBe('resync_required');
  });

  it('reconnects with exponential backoff and resumes from the last seq', () => {
    const t = setup(null);
    t.client.start();
    t.sockets[0].open();
    t.sockets[0].receive(welcome('fresh', 100));
    t.sockets[0].receive({ type: 'order.updated', seq: 101, data: {} });
    t.sockets[0].serverClose();
    // random() = 0: 0.5 s, 1 s, 2 s for base 1 s.
    expect(t.states.at(-1)).toEqual({ s: 'reconnecting', retryInMs: 500 });
    t.timers.advance(500);
    expect(t.sockets).toHaveLength(2);
    t.sockets[1].serverClose();
    expect(t.states.at(-1)).toEqual({ s: 'reconnecting', retryInMs: 1000 });
    t.timers.advance(1000);
    t.sockets[2].serverClose();
    expect(t.states.at(-1)).toEqual({ s: 'reconnecting', retryInMs: 2000 });
    t.timers.advance(2000);
    t.sockets[3].open();
    expect(t.sockets[3].sent[0]).toEqual({ type: 'hello', since: 101 });
    t.sockets[3].receive(welcome('replayed', 101, 0));
    // A successful welcome resets the backoff.
    t.sockets[3].serverClose();
    expect(t.states.at(-1)).toEqual({ s: 'reconnecting', retryInMs: 500 });
  });

  it('pings when idle and drops a connection that does not answer', () => {
    const t = setup(null);
    t.client.start();
    t.sockets[0].open();
    t.sockets[0].receive(welcome('fresh', 1));
    t.timers.advance(25_000);
    expect(t.sockets[0].sent.at(-1)).toEqual({ type: 'ping' });
    t.timers.advance(10_000);
    expect(t.sockets[0].closed?.code).toBe(4003);
    expect(t.client.currentState).toBe('reconnecting');
  });

  it('drops a socket that never sends welcome', () => {
    const t = setup(null);
    t.client.start();
    t.sockets[0].open();
    t.timers.advance(10_000);
    expect(t.sockets[0].closed?.code).toBe(4001);
  });

  it('stays down after stop()', () => {
    const t = setup(null);
    t.client.start();
    t.sockets[0].open();
    t.client.stop();
    t.sockets[0].serverClose();
    t.timers.advance(60_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.client.currentState).toBe('stopped');
  });
});
