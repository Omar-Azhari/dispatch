// WebSocket client for /api/v1/realtime.
//
// Protocol: send {"type":"hello","since":<seq|null>} → receive welcome{resume, head_seq} →
// replayed events (if any) → live events. Every durable event carries a per-workspace seq. The
// client remembers the highest seq it has applied and resumes from it after a reconnect, so a
// short disconnect loses nothing. If the server cannot replay (cursor too old or from the future)
// it answers resume:"resync_required" and the caller refetches its snapshot.

export type ConnState = "connecting" | "live" | "reconnecting" | "offline" | "stale";

export interface ServerMessage {
  type: string;
  seq?: number;
  at?: string;
  correlation_id?: string;
  data?: unknown;
}

export interface Welcome {
  type: "welcome";
  resume: "fresh" | "replayed" | "resync_required";
  head_seq: number;
  replayed?: number;
  server_time: string;
  role: string;
}

export interface RealtimeOptions {
  url?: string;
  /** Cursor to resume from on the first connect (typically the snapshot's head_seq). */
  initialSince: () => number | null;
  onEvent: (m: ServerMessage) => void;
  onWelcome: (w: Welcome) => void;
  onState: (s: ConnState, detail?: string) => void;
  /** Called after repeated failures before a welcome; resolve false if the session is gone. */
  probeSession?: () => Promise<boolean>;
  staleAfterMs?: number;
}

const PING_MS = 20_000;

export class RealtimeClient {
  private ws: WebSocket | null = null;
  private opts: RealtimeOptions;
  private lastSeq: number | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastMessageAt = 0;
  private stopped = false;
  private state: ConnState = "connecting";
  private welcomed = false;
  private helloSince: number | null = null;

  constructor(opts: RealtimeOptions) {
    this.opts = opts;
  }

  get seq() {
    return this.lastSeq;
  }

  start() {
    this.stopped = false;
    window.addEventListener("online", this.handleOnline);
    window.addEventListener("offline", this.handleOffline);
    this.watchdog = setInterval(this.checkStale, 5_000);
    this.connect();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener("online", this.handleOnline);
    window.removeEventListener("offline", this.handleOffline);
    if (this.timer) clearTimeout(this.timer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.ws?.close(1000, "client stopped");
    this.ws = null;
  }

  /** Reconnect now (e.g. user pressed Retry). */
  reconnect() {
    this.attempt = 0;
    this.ws?.close(4000, "manual reconnect");
    this.scheduleConnect(0);
  }

  private setState(s: ConnState, detail?: string) {
    this.state = s;
    this.opts.onState(s, detail);
  }

  private connect() {
    if (this.stopped) return;
    if (!navigator.onLine) {
      this.setState("offline");
      return;
    }
    this.welcomed = false;
    this.setState(this.attempt === 0 && this.lastSeq === null ? "connecting" : "reconnecting");
    const url = this.opts.url ?? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/realtime`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleConnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      const since = this.lastSeq ?? this.opts.initialSince();
      this.helloSince = since;
      ws.send(JSON.stringify({ type: "hello", since }));
    };
    ws.onmessage = (ev) => {
      this.lastMessageAt = Date.now();
      let m: ServerMessage;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.type === "welcome") {
        const w = m as unknown as Welcome;
        this.welcomed = true;
        this.attempt = 0;
        if (w.resume !== "replayed") this.lastSeq = w.head_seq;
        else if (this.lastSeq === null) this.lastSeq = this.helloSince;
        this.opts.onWelcome(w);
        this.setState("live");
        this.startPing();
        return;
      }
      if (m.type === "pong") return;
      if (typeof m.seq === "number" && m.seq > 0) {
        if (this.lastSeq !== null && m.seq <= this.lastSeq) return; // already applied
        this.lastSeq = m.seq;
      }
      this.opts.onEvent(m);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.stopped) return;
      if (!navigator.onLine) {
        this.setState("offline");
        return;
      }
      const detail = ev.code === 4008 ? "Connection was too slow; resuming." : undefined;
      this.setState("reconnecting", detail);
      if (!this.welcomed && this.attempt >= 2 && this.opts.probeSession) {
        void this.opts.probeSession().then((ok) => {
          if (ok) this.scheduleConnect();
        });
        return;
      }
      this.scheduleConnect(ev.code === 4008 ? 250 : undefined);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private scheduleConnect(delay?: number) {
    if (this.timer) clearTimeout(this.timer);
    const base = Math.min(30_000, 1_000 * 2 ** this.attempt);
    const wait = delay ?? Math.round(base / 2 + Math.random() * (base / 2)); // jittered backoff
    this.attempt++;
    this.timer = setTimeout(() => this.connect(), wait);
  }

  private startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "ping" }));
    }, PING_MS);
  }

  private checkStale = () => {
    if (this.state !== "live") return;
    const limit = this.opts.staleAfterMs ?? 50_000;
    if (Date.now() - this.lastMessageAt > limit) {
      this.setState("stale", "No updates received recently; reconnecting.");
      this.ws?.close(4000, "stale");
    }
  };

  private handleOnline = () => {
    this.attempt = 0;
    this.scheduleConnect(100);
  };

  private handleOffline = () => {
    this.setState("offline");
    this.ws?.close(4000, "offline");
  };
}
