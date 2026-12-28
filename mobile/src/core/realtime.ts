import { backoffDelay, REALTIME_BACKOFF, type BackoffPolicy } from './backoff';
import type { RealtimeEvent, WelcomeMessage } from './types';

// Minimal WebSocket surface, so the client runs against React Native's WebSocket, the browser's,
// or a fake in tests.
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null;
}

export type SocketFactory = (url: string, token: string) => SocketLike;

export type RealtimeState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'stopped';

export interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (h: unknown) => void;
}

export interface RealtimeOptions {
  url: string;
  token: string;
  socketFactory: SocketFactory;
  loadCursor: () => number | null;
  saveCursor: (seq: number) => void;
  onEvent: (e: RealtimeEvent) => void;
  onWelcome: (w: WelcomeMessage) => void;
  onState: (s: RealtimeState, info: { attempt: number; retryInMs: number | null }) => void;
  /** Called for each app-level pong (diagnostics). */
  onPong?: () => void;
  timers?: Timers;
  random?: () => number;
  backoff?: BackoffPolicy;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  welcomeTimeoutMs?: number;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * Client for GET /api/v1/realtime.
 *
 * Protocol (dispatch/api/internal/httpapi/ws.go): after the socket opens the client sends
 * {"type":"hello","since":<last seq or null>} (the server waits 5 s), receives a welcome with
 * resume = fresh | replayed | resync_required and head_seq, then events {type, seq, data}.
 * App-level {"type":"ping"} is answered with {"type":"pong"}.
 *
 * The cursor only advances from what this socket actually delivered: event seqs, and head_seq
 * once all announced replayed events have arrived. Reconnects use exponential backoff + jitter.
 */
export class RealtimeClient {
  private readonly o: Required<Omit<RealtimeOptions, 'timers' | 'random' | 'backoff' | 'onPong'>> & {
    onPong?: () => void;
    timers: Timers;
    random: () => number;
    backoff: BackoffPolicy;
  };
  private socket: SocketLike | null = null;
  private generation = 0;
  private attempt = 0;
  private state: RealtimeState = 'idle';
  private reconnectTimer: unknown = null;
  private welcomeTimer: unknown = null;
  private pingTimer: unknown = null;
  private pongTimer: unknown = null;
  private replayRemaining = 0;
  private replayHead = 0;
  private stopped = false;

  constructor(opts: RealtimeOptions) {
    this.o = {
      pingIntervalMs: 25_000,
      pongTimeoutMs: 10_000,
      welcomeTimeoutMs: 10_000,
      ...opts,
      timers: opts.timers ?? defaultTimers,
      random: opts.random ?? Math.random,
      backoff: opts.backoff ?? REALTIME_BACKOFF,
    };
  }

  get currentState(): RealtimeState {
    return this.state;
  }

  start(): void {
    this.stopped = false;
    if (this.socket || this.reconnectTimer) return;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearAll();
    const s = this.socket;
    this.socket = null;
    this.generation++;
    if (s) {
      try {
        s.close(1000, 'client stopped');
      } catch {
        // ignore
      }
    }
    this.setState('stopped', null);
  }

  /** Skips the remaining backoff (for example when the network comes back). */
  reconnectNow(): void {
    if (this.stopped || this.state === 'live' || this.state === 'connecting') return;
    if (this.reconnectTimer) {
      this.o.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connect();
  }

  private setState(s: RealtimeState, retryInMs: number | null): void {
    this.state = s;
    this.o.onState(s, { attempt: this.attempt, retryInMs });
  }

  private clearAll(): void {
    for (const t of [this.reconnectTimer, this.welcomeTimer, this.pingTimer, this.pongTimer]) {
      if (t) this.o.timers.clearTimeout(t);
    }
    this.reconnectTimer = this.welcomeTimer = this.pingTimer = this.pongTimer = null;
  }

  private connect(): void {
    this.reconnectTimer = null;
    const gen = ++this.generation;
    this.setState('connecting', null);
    let s: SocketLike;
    try {
      s = this.o.socketFactory(this.o.url, this.o.token);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = s;
    s.onopen = () => {
      if (gen !== this.generation) return;
      const since = this.o.loadCursor();
      s.send(JSON.stringify({ type: 'hello', since: since ?? null }));
      this.welcomeTimer = this.o.timers.setTimeout(() => this.drop(gen, 4001, 'no welcome'), this.o.welcomeTimeoutMs);
    };
    s.onmessage = (ev) => {
      if (gen !== this.generation) return;
      this.handleMessage(gen, ev.data);
    };
    s.onerror = () => {
      // React Native reports the details in onclose; nothing to do here.
    };
    s.onclose = () => {
      if (gen !== this.generation) return;
      this.socket = null;
      this.clearAll();
      if (!this.stopped) this.scheduleReconnect();
    };
  }

  private drop(gen: number, code: number, reason: string): void {
    if (gen !== this.generation) return;
    const s = this.socket;
    this.socket = null;
    this.generation++;
    this.clearAll();
    try {
      s?.close(code, reason);
    } catch {
      // ignore
    }
    if (!this.stopped) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    this.attempt++;
    const delay = backoffDelay(this.attempt, this.o.backoff, this.o.random);
    this.setState('reconnecting', delay);
    this.reconnectTimer = this.o.timers.setTimeout(() => this.connect(), delay);
  }

  private schedulePing(gen: number): void {
    if (this.pingTimer) this.o.timers.clearTimeout(this.pingTimer);
    this.pingTimer = this.o.timers.setTimeout(() => {
      if (gen !== this.generation || !this.socket) return;
      try {
        this.socket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        this.drop(gen, 4002, 'send failed');
        return;
      }
      this.pongTimer = this.o.timers.setTimeout(() => this.drop(gen, 4003, 'pong timeout'), this.o.pongTimeoutMs);
    }, this.o.pingIntervalMs);
  }

  private advanceCursor(seq: number): void {
    const cur = this.o.loadCursor();
    if (cur === null || seq > cur) this.o.saveCursor(seq);
  }

  private handleMessage(gen: number, raw: unknown): void {
    let msg: { type?: string; seq?: number } & Record<string, unknown>;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    // Any traffic proves the connection is alive.
    if (this.pongTimer) {
      this.o.timers.clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    if (msg.type === 'welcome') {
      const w = msg as unknown as WelcomeMessage;
      if (this.welcomeTimer) {
        this.o.timers.clearTimeout(this.welcomeTimer);
        this.welcomeTimer = null;
      }
      this.attempt = 0;
      if (w.resume === 'replayed' && w.replayed > 0) {
        this.replayRemaining = w.replayed;
        this.replayHead = w.head_seq;
      } else {
        this.replayRemaining = 0;
        if (w.resume === 'resync_required') {
          // The gap is too large to replay: jump to head; the app refetches its snapshot.
          this.o.saveCursor(w.head_seq);
        } else {
          this.advanceCursor(w.head_seq);
        }
      }
      this.setState('live', null);
      this.o.onWelcome(w);
      this.schedulePing(gen);
      return;
    }
    if (msg.type === 'pong') {
      this.o.onPong?.();
      this.schedulePing(gen);
      return;
    }
    if (typeof msg.seq === 'number') {
      this.advanceCursor(msg.seq);
      if (this.replayRemaining > 0) {
        this.replayRemaining--;
        if (this.replayRemaining === 0) this.advanceCursor(this.replayHead);
      }
    }
    this.o.onEvent(msg as RealtimeEvent);
    this.schedulePing(gen);
  }
}
