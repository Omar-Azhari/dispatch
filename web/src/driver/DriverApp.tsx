import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, Navigate, Route, Routes, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  Check,
  ChevronRight,
  CloudOff,
  LogOut,
  MapPin,
  Navigation,
  RefreshCw,
  Repeat,
  WifiOff,
} from "lucide-react";
import { api, ApiError } from "../lib/api";
import { FAILURE_LABEL, STATUS_LABEL, bytes, humanize } from "../lib/format";
import { dateTime, time, windowLabel } from "../lib/time";
import { RealtimeClient, type ConnState } from "../lib/realtime";
import type { Conflict, DriverOrder, DriverToday, Meta, OrderStatus } from "../lib/types";
import { useSession } from "../app/session";
import { useToast } from "../app/toast";
import { Dialog, ErrorState, Field, SkeletonRows, Spinner, StatusPill } from "../components/ui";
import { BrandMark } from "../app/Shell";
import { effectiveStatus, newEventId, nextStatuses, type Intent, type Outbox, type Snapshot } from "./queue";
import { useOutbox } from "./useOutbox";
import { useDeviceLocation } from "./location";

const ACTION_LABEL: Partial<Record<OrderStatus, string>> = {
  en_route: "Start driving to this stop",
  arrived: "I've arrived",
  delivered: "Mark delivered",
  failed: "Could not deliver",
};

const CONFIRM_METHODS = [
  { v: "handed_to_recipient", label: "Handed to the recipient" },
  { v: "reception", label: "Left with reception or a neighbour" },
  { v: "safe_place", label: "Left in a safe place" },
];

function cacheKey(userId: string) {
  return `dispatch.driver.today.${userId}`;
}

export function DriverApp() {
  const { me, loading, error, refresh } = useSession();
  if (loading)
    return (
      <div className="drv-app" style={{ padding: 24 }}>
        <SkeletonRows rows={5} />
      </div>
    );
  if (error && !me) return <ErrorState error={error} onRetry={refresh} />;
  if (!me) return <Navigate to="/login" replace state={{ from: "/driver" }} />;
  if (me.principal.role !== "driver") return <Navigate to="/board" replace />;
  return <DriverHome userId={me.principal.user_id} name={me.principal.display_name} />;
}

function DriverHome({ userId, name }: { userId: string; name: string }) {
  const { box, snap, error: storeError } = useOutbox(userId);
  const qc = useQueryClient();
  const { logout } = useSession();
  const [conn, setConn] = useState<ConnState>("connecting");
  const [netOnline, setNetOnline] = useState(navigator.onLine);
  const offline = snap.paused || !netOnline;

  useEffect(() => {
    const on = () => setNetOnline(true);
    const off = () => setNetOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);

  const today = useQuery({
    queryKey: ["driver-today"],
    queryFn: async () => {
      const t = await api.get<DriverToday>("/api/v1/driver/today");
      try {
        localStorage.setItem(cacheKey(userId), JSON.stringify(t));
      } catch {
        /* quota or private mode */
      }
      return t;
    },
    enabled: !snap.paused,
    refetchInterval: snap.paused ? false : 60_000,
    retry: (n, e) => (e as ApiError).status === 0 && n < 1,
    initialData: () => {
      try {
        const raw = localStorage.getItem(cacheKey(userId));
        return raw ? (JSON.parse(raw) as DriverToday) : undefined;
      } catch {
        return undefined;
      }
    },
    initialDataUpdatedAt: 0,
  });

  // Realtime: the server only sends this driver their own orders, routes and conflicts.
  const headSeq = useRef<number | null>(null);
  headSeq.current = today.data?.head_seq ?? null;
  useEffect(() => {
    if (snap.paused) {
      setConn("offline");
      return;
    }
    let t: ReturnType<typeof setTimeout> | null = null;
    const rc = new RealtimeClient({
      initialSince: () => headSeq.current,
      onEvent: () => {
        if (t) return;
        t = setTimeout(() => {
          t = null;
          void qc.invalidateQueries({ queryKey: ["driver-today"] });
        }, 300);
      },
      onWelcome: (w) => {
        if (w.resume !== "replayed") void qc.invalidateQueries({ queryKey: ["driver-today"] });
        void box?.flush();
      },
      onState: (s) => setConn(s),
    });
    rc.start();
    return () => {
      rc.stop();
      if (t) clearTimeout(t);
    };
  }, [snap.paused, qc, box]);

  // Refresh the server view once an intent settles, so statuses match the server.
  const settled = snap.intents.filter((i) => i.settled_at).length;
  useEffect(() => {
    if (settled) void qc.invalidateQueries({ queryKey: ["driver-today"] });
  }, [settled, qc]);

  const t = today.data;
  useDeviceLocation(!!t?.shift && t.shift.status === "active" && t.shift.location_mode === "device" && !offline);

  return (
    <div className="drv-app">
      <header className="drv-top">
        <div className="row" style={{ gap: 10 }}>
          <BrandMark />
          <div style={{ lineHeight: 1.2 }}>
            <div style={{ fontWeight: 600 }}>{name}</div>
            <div className="muted" style={{ fontSize: 12 }}>
              {t?.workspace.name ?? "Driver"} · demo
            </div>
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <SyncChip snap={snap} offline={offline} conn={conn} />
          <button type="button" className="btn btn-ghost btn-icon" aria-label="Sign out" onClick={() => void logout()}>
            <LogOut size={16} aria-hidden />
          </button>
        </div>
      </header>
      {storeError && (
        <div className="banner banner-bad" role="alert" style={{ margin: 12 }}>
          {storeError}
        </div>
      )}
      <main id="main" className="drv-main">
        {!t && today.isPending ? (
          <SkeletonRows rows={6} />
        ) : !t ? (
          <ErrorState error={today.error} onRetry={() => void today.refetch()} />
        ) : !box ? (
          <SkeletonRows rows={6} />
        ) : (
          <Routes>
            <Route
              index
              element={<TodayView t={t} box={box} snap={snap} offline={offline} stale={today.isError || snap.paused} />}
            />
            <Route path="orders/:id" element={<StopView t={t} box={box} snap={snap} offline={offline} />} />
            <Route path="*" element={<Navigate to="/driver" replace />} />
          </Routes>
        )}
      </main>
    </div>
  );
}

function SyncChip({ snap, offline, conn }: { snap: Snapshot; offline: boolean; conn: ConnState }) {
  const waiting =
    snap.intents.filter((i) => i.state === "queued" || i.state === "sending").length +
    snap.proofs.filter((p) => p.state === "queued" || p.state === "sending").length;
  let cls = "conn-live";
  let text = "All synced";
  if (offline) {
    cls = "conn-offline";
    text = waiting ? `Offline · ${waiting} waiting` : "Offline";
  } else if (snap.syncing) {
    cls = "conn-connecting";
    text = "Syncing…";
  } else if (waiting) {
    cls = "conn-reconnecting";
    text = `${waiting} waiting`;
  } else if (conn !== "live") {
    cls = "conn-reconnecting";
    text = "Connecting…";
  }
  return (
    <span className={`conn ${cls}`} role="status" aria-live="polite">
      <i aria-hidden /> {text}
    </span>
  );
}

function orderedStops(t: DriverToday) {
  const seq = new Map<string, number>();
  if (t.route && !t.route.stale) t.route.stops.forEach((s) => seq.set(s.stop_id, s.sequence));
  return [...t.orders].sort((a, b) => {
    const sa = seq.get(a.id) ?? 1e6;
    const sb = seq.get(b.id) ?? 1e6;
    if (sa !== sb) return sa - sb;
    return +new Date(a.window.start) - +new Date(b.window.start);
  });
}

function TodayView({
  t,
  box,
  snap,
  offline,
  stale,
}: {
  t: DriverToday;
  box: Outbox;
  snap: Snapshot;
  offline: boolean;
  stale: boolean;
}) {
  const stops = orderedStops(t);
  const view = stops.map((o) => ({ o, ...effectiveStatus(o, o.id, snap.intents) }));
  const active = view.filter((x) => ["assigned", "en_route", "arrived"].includes(x.status));
  const done = view.filter((x) => !["assigned", "en_route", "arrived"].includes(x.status));
  const serverConflictIds = new Set(t.conflicts.map((c) => c.client_event_id));
  const localProblems = snap.intents.filter(
    (i) => (i.state === "conflict" && !serverConflictIds.has(i.client_event_id)) || i.state === "rejected",
  );

  return (
    <div className="stack">
      <OfflineBar box={box} snap={snap} offline={offline} stale={stale} />
      {(t.conflicts.length > 0 || localProblems.length > 0) && (
        <section aria-labelledby="att-h" className="stack-sm">
          <h2 id="att-h" className="drv-h">
            Needs your attention
          </h2>
          {t.conflicts.map((c) => (
            <ConflictItem key={c.id} c={c} offline={offline} />
          ))}
          {localProblems.map((i) => (
            <LocalProblem key={i.client_event_id} i={i} box={box} />
          ))}
        </section>
      )}
      <ShiftCard t={t} offline={offline} />
      <section aria-labelledby="next-h">
        <h2 id="next-h" className="drv-h">
          Stops ({active.length}){t.route && !t.route.stale && <span className="muted"> · in planned order</span>}
        </h2>
        {active.length === 0 ? (
          <div className="card card-pad muted">No stops assigned right now. New assignments appear here.</div>
        ) : (
          <ol className="drv-list">
            {active.map(({ o, status, pending }, i) => (
              <li key={o.id}>
                <Link to={`/driver/orders/${o.id}`} className="drv-stop">
                  <span className="seq">{i + 1}</span>
                  <div className="grow">
                    <div className="row row-wrap" style={{ gap: 6 }}>
                      <span className="mono" style={{ fontWeight: 600 }}>
                        {o.reference}
                      </span>
                      <StatusPill status={status} />
                      {pending && (
                        <span className="pill tone-warn">
                          <CloudOff size={11} aria-hidden /> Waiting to sync
                        </span>
                      )}
                    </div>
                    <div style={{ marginTop: 2 }}>{o.dropoff.label}</div>
                    <div
                      className={`tabular ${+new Date(o.window.end) < Date.now() ? "risk" : "muted"}`}
                      style={{ fontSize: 13 }}
                    >
                      {windowLabel(o.window)}
                      {+new Date(o.window.end) < Date.now() && " · window has passed"}
                    </div>
                  </div>
                  <ChevronRight size={18} aria-hidden className="muted" />
                </Link>
              </li>
            ))}
          </ol>
        )}
      </section>
      {done.length > 0 && (
        <section aria-labelledby="done-h">
          <h2 id="done-h" className="drv-h">
            Finished ({done.length})
          </h2>
          <ul className="drv-list">
            {done.map(({ o, status, pending }) => (
              <li key={o.id}>
                <Link to={`/driver/orders/${o.id}`} className="drv-stop is-done">
                  <div className="grow">
                    <div className="row row-wrap" style={{ gap: 6 }}>
                      <span className="mono">{o.reference}</span>
                      <StatusPill status={status} />
                      {pending && <span className="pill tone-warn">Waiting to sync</span>}
                    </div>
                    <div className="muted" style={{ fontSize: 13 }}>
                      {o.dropoff.label}
                    </div>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <Notifications offline={offline} />
      <p className="muted" style={{ fontSize: 12, textAlign: "center", padding: "8px 0 24px" }}>
        Fictional deliveries for a demo. Positions and ETAs are estimates.
      </p>
    </div>
  );
}

function OfflineBar({ box, snap, offline, stale }: { box: Outbox; snap: Snapshot; offline: boolean; stale: boolean }) {
  const toast = useToast();
  const waiting = snap.intents.filter((i) => i.state === "queued" || i.state === "sending").length;
  const replay = async () => {
    try {
      const r = await box.replayLastBatch();
      if (r)
        toast.ok(
          `Sent the last batch again: ${r.applied} applied, ${r.duplicates} recognised as repeats`,
          "Each action is applied once, however often it is sent.",
        );
    } catch (e) {
      toast.error("Could not resend", (e as Error).message);
    }
  };
  return (
    <div className={`card card-pad drv-sync ${offline ? "is-offline" : ""}`}>
      <div className="row between row-wrap" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 8 }}>
          {offline ? <WifiOff size={18} aria-hidden /> : <Check size={18} aria-hidden />}
          <div>
            <div style={{ fontWeight: 500 }}>
              {snap.paused
                ? "Working offline (simulated no signal)"
                : offline
                  ? "No connection"
                  : waiting
                    ? "Sending your updates…"
                    : "Connected"}
            </div>
            <div className="muted" style={{ fontSize: 13 }}>
              {offline
                ? waiting
                  ? `${waiting} action${waiting === 1 ? "" : "s"} saved on this device. They send automatically when you are back online.`
                  : "Actions you take are saved on this device and sent later."
                : snap.lastSyncAt
                  ? `Last sync ${time(new Date(snap.lastSyncAt))}${snap.lastError ? ` · ${snap.lastError}` : ""}`
                  : "Your updates send straight away."}
              {stale && !offline && " Showing the last saved list."}
            </div>
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {!offline && waiting > 0 && (
            <button type="button" className="btn btn-sm" onClick={() => void box.flush()}>
              <RefreshCw size={14} aria-hidden /> Retry now
            </button>
          )}
          <label className="check" style={{ alignItems: "center", fontSize: 13 }}>
            <input type="checkbox" checked={snap.paused} onChange={(e) => void box.setPaused(e.target.checked)} />
            Simulate no signal
          </label>
        </div>
      </div>
      {!offline && box.canReplay() && (
        <div style={{ marginTop: 8 }}>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void replay()}>
            <Repeat size={14} aria-hidden /> Demo: resend the last batch
          </button>
        </div>
      )}
    </div>
  );
}

function ConflictItem({ c, offline }: { c: Conflict; offline: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState("");
  const [open, setOpen] = useState(false);
  const ack = useMutation({
    mutationFn: () => api.post(`/api/v1/driver/conflicts/${c.id}/ack`, { note }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["driver-today"] });
      toast.ok("Thanks. Your dispatcher has your note.");
      setOpen(false);
    },
    onError: (e) => toast.error("Not sent", (e as ApiError).message),
  });
  return (
    <div className="banner banner-warn" style={{ alignItems: "flex-start" }}>
      <AlertTriangle size={18} aria-hidden />
      <div className="grow">
        <strong>
          {c.order_reference}: your “{STATUS_LABEL[c.attempted_status].toLowerCase()}” was not applied
        </strong>
        <div style={{ marginTop: 2 }}>
          {c.reason === "reassigned"
            ? "This delivery was given to another driver while you were offline."
            : c.reason === "cancelled"
              ? "This delivery was cancelled while you were offline."
              : `The delivery was already ${STATUS_LABEL[c.server_status].toLowerCase()}.`}{" "}
          A dispatcher will review what you recorded at {time(c.occurred_at)}.
        </div>
        {c.driver_ack_at ? (
          <div className="muted" style={{ marginTop: 4 }}>
            You added a note. Waiting for the dispatcher.
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-sm"
            style={{ marginTop: 8 }}
            disabled={offline}
            onClick={() => setOpen(true)}
          >
            Add a note for the dispatcher
          </button>
        )}
      </div>
      {open && (
        <Dialog
          open
          title={`Note about ${c.order_reference}`}
          onClose={() => setOpen(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" disabled={ack.isPending} onClick={() => ack.mutate()}>
                {ack.isPending && <Spinner />} Send
              </button>
            </>
          }
        >
          <Field
            label="What happened at the stop?"
            hint="For example: parcel is still in the van, or it was left at reception."
          >
            {(id, d) => (
              <textarea
                id={id}
                aria-describedby={d}
                className="textarea"
                maxLength={500}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            )}
          </Field>
        </Dialog>
      )}
    </div>
  );
}

function LocalProblem({ i, box }: { i: Intent; box: Outbox }) {
  return (
    <div
      className={`banner ${i.state === "rejected" ? "banner-bad" : "banner-warn"}`}
      style={{ alignItems: "flex-start" }}
    >
      <AlertTriangle size={18} aria-hidden />
      <div className="grow">
        <strong>
          {i.reference}: “{STATUS_LABEL[i.to_status].toLowerCase()}”{" "}
          {i.state === "rejected" ? "was refused" : "needs review"}
        </strong>
        <div style={{ marginTop: 2 }}>{i.last_error ?? "The server could not apply this action."}</div>
        <button
          type="button"
          className="btn btn-sm"
          style={{ marginTop: 8 }}
          onClick={() => void box.dismiss(i.client_event_id)}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

function ShiftCard({ t, offline }: { t: DriverToday; offline: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const s = t.shift;
  const end = useMutation({
    mutationFn: () => api.post("/api/v1/driver/shift/end"),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["driver-today"] });
      toast.ok("Shift ended. Location sharing has stopped.");
    },
    onError: (e) => toast.error("Shift not ended", (e as ApiError).message),
  });
  if (!s) return <div className="card card-pad muted">No shift scheduled today</div>;
  return (
    <section className="card card-pad" aria-labelledby="shift-h">
      <div className="row between row-wrap" style={{ gap: 8 }}>
        <div>
          <h2 id="shift-h" style={{ fontSize: "var(--fs-md)" }}>
            Shift {time(s.starts_at)}–{time(s.ends_at)}
          </h2>
          <div className="muted" style={{ fontSize: 13 }}>
            {s.status === "active"
              ? `Started ${time(s.started_at)} · ${s.location_mode === "device" ? "sharing this device's location while the app is open" : "location simulated by the demo"}`
              : s.status === "ended"
                ? `Ended ${time(s.ended_at)}`
                : `From ${s.start_label}`}
          </div>
        </div>
        {s.status === "scheduled" && (
          <button type="button" className="btn btn-primary" disabled={offline} onClick={() => setOpen(true)}>
            Start shift
          </button>
        )}
        {s.status === "active" && (
          <button type="button" className="btn" disabled={offline || end.isPending} onClick={() => end.mutate()}>
            End shift
          </button>
        )}
      </div>
      {s.status === "active" && s.location_mode === "device" && (
        <div className="hint" style={{ marginTop: 8 }}>
          <MapPin size={12} aria-hidden style={{ verticalAlign: -1 }} /> Your browser sends your position only while
          this page is open. End the shift to stop.
        </div>
      )}
      {open && <StartShiftDialog onClose={() => setOpen(false)} />}
    </section>
  );
}

function StartShiftDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [mode, setMode] = useState<"simulated" | "device">("simulated");
  const [consent, setConsent] = useState(false);
  const geoAvailable = "geolocation" in navigator && window.isSecureContext;
  const m = useMutation({
    mutationFn: () => api.post("/api/v1/driver/shift/start", { location_mode: mode, consent }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["driver-today"] });
      toast.ok("Shift started");
      onClose();
    },
    onError: (e) => toast.error("Shift not started", (e as ApiError).message),
  });
  return (
    <Dialog
      open
      title="Start your shift"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!consent || m.isPending}
            onClick={() => m.mutate()}
          >
            {m.isPending && <Spinner />} Start shift
          </button>
        </>
      }
    >
      <div className="stack">
        <p>Dispatch uses your position during the shift to offer you nearby deliveries. Choose how it is provided:</p>
        <fieldset className="stack-sm" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="sr-only">Location source</legend>
          <label className="check">
            <input type="radio" name="mode" checked={mode === "simulated"} onChange={() => setMode("simulated")} />
            <span>
              <strong>Simulated (demo)</strong>
              <br />
              <span className="muted">The demo simulator moves your marker. Your real location is not used.</span>
            </span>
          </label>
          <label className="check">
            <input
              type="radio"
              name="mode"
              checked={mode === "device"}
              disabled={!geoAvailable}
              onChange={() => setMode("device")}
            />
            <span>
              <strong>This device</strong>
              <br />
              <span className="muted">
                {geoAvailable
                  ? "Your browser asks for permission, then sends your position about every 15 seconds while this page is open. Nothing runs in the background."
                  : "Not available here: the browser needs a secure (HTTPS or localhost) page with location support."}
              </span>
            </span>
          </label>
        </fieldset>
        <label className="check">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          <span>I agree to share my location as described until I end this shift.</span>
        </label>
      </div>
    </Dialog>
  );
}

function Notifications({ offline }: { offline: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["driver-notifications"],
    queryFn: () =>
      api.get<{
        items: {
          id: string;
          title: string;
          body: string;
          created_at: string;
          read_at: string | null;
          order_id: string | null;
        }[];
      }>("/api/v1/driver/notifications"),
    enabled: !offline,
    refetchInterval: 60_000,
  });
  const read = useMutation({
    mutationFn: () => api.post("/api/v1/driver/notifications/read"),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["driver-notifications"] }),
  });
  const items = q.data?.items ?? [];
  if (!items.length) return null;
  const unread = items.filter((n) => !n.read_at).length;
  return (
    <section aria-labelledby="upd-h">
      <div className="row between">
        <h2 id="upd-h" className="drv-h">
          Updates {unread > 0 && <span className="pill tone-info">{unread} new</span>}
        </h2>
        {unread > 0 && (
          <button type="button" className="btn btn-sm btn-ghost" disabled={offline} onClick={() => read.mutate()}>
            Mark all read
          </button>
        )}
      </div>
      <ul className="drv-list">
        {items.slice(0, 8).map((n) => (
          <li key={n.id} className="card card-pad" style={{ fontSize: 14, opacity: n.read_at ? 0.75 : 1 }}>
            <div style={{ fontWeight: 500 }}>{n.title}</div>
            {n.body && <div className="muted">{n.body}</div>}
            <div className="muted" style={{ fontSize: 12 }}>
              {dateTime(n.created_at)}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function StopView({ t, box, snap, offline }: { t: DriverToday; box: Outbox; snap: Snapshot; offline: boolean }) {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const o = t.orders.find((x) => x.id === id);
  const [sheet, setSheet] = useState<"delivered" | "failed" | null>(null);
  const toast = useToast();
  if (!o)
    return (
      <div className="stack">
        <BackToday />
        <div className="card card-pad">
          This delivery is no longer on your list. It may have been reassigned or cancelled.
        </div>
      </div>
    );
  const eff = effectiveStatus(o, o.id, snap.intents);
  const next = nextStatuses(eff.status);
  const history = snap.intents.filter((i) => i.order_id === o.id);
  const proofs = snap.proofs.filter((p) => p.order_id === o.id);

  const act = async (to: OrderStatus) => {
    if (to === "delivered" || to === "failed") return setSheet(to);
    await box.enqueue({
      client_event_id: newEventId(),
      order_id: o.id,
      reference: o.reference,
      to_status: to,
      occurred_at: new Date().toISOString(),
      base_version: o.version,
    });
    toast.ok(offline ? `${STATUS_LABEL[to]} saved on this device` : `${STATUS_LABEL[to]}`);
  };

  return (
    <div className="stack">
      <BackToday />
      <section className="card card-pad stack-sm" aria-labelledby="stop-h">
        <div className="row row-wrap" style={{ gap: 8 }}>
          <h2 id="stop-h" className="mono" style={{ fontSize: "var(--fs-xl)" }}>
            {o.reference}
          </h2>
          <StatusPill status={eff.status} />
          {eff.pending && (
            <span className="pill tone-warn">
              <CloudOff size={11} aria-hidden /> Waiting to sync
            </span>
          )}
        </div>
        <div style={{ fontSize: 16 }}>{o.dropoff.label}</div>
        <dl className="dl">
          <dt>Window</dt>
          <dd className="tabular">{windowLabel(o.window)}</dd>
          <dt>Time at stop</dt>
          <dd>{o.service_minutes} min</dd>
          {o.recipient_placeholder && (
            <>
              <dt>Recipient</dt>
              <dd>{o.recipient_placeholder}</dd>
            </>
          )}
          {o.notes && (
            <>
              <dt>Notes</dt>
              <dd>{o.notes}</dd>
            </>
          )}
          <dt>Priority</dt>
          <dd>{humanize(o.priority)}</dd>
        </dl>
        <a
          className="btn btn-ghost btn-sm"
          style={{ alignSelf: "flex-start" }}
          href={`https://www.openstreetmap.org/?mlat=${o.dropoff.lat}&mlon=${o.dropoff.lng}#map=17/${o.dropoff.lat}/${o.dropoff.lng}`}
          target="_blank"
          rel="noreferrer"
        >
          <Navigation size={14} aria-hidden /> Open location in OpenStreetMap
        </a>
      </section>

      {o.assigned_to_you && next.length > 0 && (
        <div className="drv-actions">
          {next.map((s) => (
            <button
              key={s}
              type="button"
              className={`btn btn-lg btn-block ${s === "failed" ? "" : "btn-primary"}`}
              onClick={() => void act(s)}
            >
              {ACTION_LABEL[s] ?? STATUS_LABEL[s]}
            </button>
          ))}
          {offline && (
            <p className="hint">You are offline. The action is saved on this device and sent when you reconnect.</p>
          )}
        </div>
      )}
      {!o.assigned_to_you && <div className="banner banner-warn">This delivery is no longer assigned to you.</div>}

      {(history.length > 0 || proofs.length > 0) && (
        <section className="card" aria-labelledby="dev-h">
          <div className="card-head">
            <h3 id="dev-h">On this device</h3>
          </div>
          <ul className="stops">
            {history.map((i) => (
              <li key={i.client_event_id} style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
                <div>
                  {STATUS_LABEL[i.to_status]}
                  {i.reason && ` · ${FAILURE_LABEL[i.reason] ?? humanize(i.reason)}`}
                  <div className="muted tabular" style={{ fontSize: 12 }}>
                    Recorded {time(i.occurred_at)}
                    {i.attempts > 1 && ` · sent ${i.attempts} times`}
                  </div>
                </div>
                <IntentBadge i={i} />
              </li>
            ))}
            {proofs.map((p) => (
              <li key={p.client_event_id} style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
                <div>
                  Photo {p.state !== "uploaded" && `(${bytes(p.blob.size)})`}
                  {p.last_error && <div className="muted">{p.last_error}</div>}
                </div>
                <span
                  className={`pill ${p.state === "uploaded" ? "tone-ok" : p.state === "rejected" ? "tone-bad" : "tone-warn"}`}
                >
                  {p.state === "uploaded" ? "Uploaded" : p.state === "rejected" ? "Refused" : "Waiting"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {sheet && (
        <OutcomeDialog
          kind={sheet}
          order={o}
          reasons={t.failure_reasons}
          onClose={() => setSheet(null)}
          onDone={async (v) => {
            await box.enqueue({
              client_event_id: newEventId(),
              order_id: o.id,
              reference: o.reference,
              to_status: sheet,
              reason: v.reason,
              note: v.note,
              confirmation: v.confirmation,
              occurred_at: new Date().toISOString(),
              base_version: o.version,
            });
            if (v.photo) {
              await box.enqueueProof({
                client_event_id: newEventId(),
                order_id: o.id,
                reference: o.reference,
                kind: "photo",
                blob: v.photo,
                file_name: "proof.jpg",
              });
            }
            setSheet(null);
            toast.ok(
              offline
                ? "Saved on this device. It will send when you reconnect."
                : sheet === "delivered"
                  ? "Delivered"
                  : "Attempt recorded",
            );
            navigate("/driver");
          }}
        />
      )}
    </div>
  );
}

function IntentBadge({ i }: { i: Intent }) {
  switch (i.state) {
    case "queued":
    case "sending":
      return <span className="pill tone-warn">Waiting</span>;
    case "applied":
      return <span className="pill tone-ok">Synced</span>;
    case "duplicate":
      return <span className="pill tone-ok">Synced (repeat ignored)</span>;
    case "conflict":
      return <span className="pill tone-warn">Needs review</span>;
    default:
      return <span className="pill tone-bad">Refused</span>;
  }
}

function BackToday() {
  return (
    <Link to="/driver" className="btn btn-ghost btn-sm" style={{ alignSelf: "flex-start", marginLeft: -8 }}>
      <ArrowLeft size={14} aria-hidden /> Today
    </Link>
  );
}

async function shrinkImage(file: File, maxBytes: number): Promise<Blob> {
  if (file.size <= maxBytes && (file.type === "image/jpeg" || file.type === "image/png")) return file;
  const bmp = await createImageBitmap(file);
  let scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  for (let i = 0; i < 4; i++) {
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.8));
    if (blob && blob.size <= maxBytes) return blob;
    scale *= 0.7;
  }
  throw new Error("The photo is too large even after shrinking it.");
}

function OutcomeDialog({
  kind,
  order,
  reasons,
  onClose,
  onDone,
}: {
  kind: "delivered" | "failed";
  order: DriverOrder;
  reasons: string[];
  onClose: () => void;
  onDone: (v: {
    reason?: string;
    note?: string;
    confirmation?: { method: string; name?: string };
    photo?: Blob;
  }) => Promise<void>;
}) {
  const meta = useQuery({ queryKey: ["meta"], queryFn: () => api.get<Meta>("/api/v1/meta"), staleTime: Infinity });
  const maxBytes = meta.data?.max_proof_bytes ?? 2 * 1024 * 1024;
  const [method, setMethod] = useState(CONFIRM_METHODS[0]!.v);
  const [name, setName] = useState("");
  const [reason, setReason] = useState(reasons[0] ?? "recipient_unavailable");
  const [note, setNote] = useState("");
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [photoErr, setPhotoErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const preview = useMemo(() => (photo ? URL.createObjectURL(photo) : null), [photo]);
  useEffect(() => () => (preview ? URL.revokeObjectURL(preview) : undefined), [preview]);
  const noteRequired = kind === "failed" && reason === "other";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (noteRequired && !note.trim()) return;
    setBusy(true);
    try {
      await onDone(
        kind === "delivered"
          ? {
              note: note.trim() || undefined,
              confirmation: { method, name: name.trim() || undefined },
              photo: photo ?? undefined,
            }
          : { reason, note: note.trim() || undefined, photo: photo ?? undefined },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={kind === "delivered" ? `Deliver ${order.reference}` : `Could not deliver ${order.reference}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Back
          </button>
          <button
            type="submit"
            form="outcome-form"
            className={`btn ${kind === "failed" ? "btn-danger" : "btn-primary"}`}
            disabled={busy || (noteRequired && !note.trim())}
          >
            {busy && <Spinner />} {kind === "delivered" ? "Confirm delivery" : "Record failed attempt"}
          </button>
        </>
      }
    >
      <form id="outcome-form" className="stack" onSubmit={(e) => void submit(e)}>
        {kind === "delivered" ? (
          <>
            <fieldset className="stack-sm" style={{ border: 0, padding: 0, margin: 0 }}>
              <legend style={{ fontWeight: 500, marginBottom: 6 }}>How was it handed over?</legend>
              {CONFIRM_METHODS.map((m) => (
                <label key={m.v} className="check">
                  <input type="radio" name="method" checked={method === m.v} onChange={() => setMethod(m.v)} />
                  {m.label}
                </label>
              ))}
            </fieldset>
            <Field
              label="Name or role given (optional)"
              hint="A role is enough, for example “front desk”. Do not record personal details."
            >
              {(id, d) => (
                <input
                  id={id}
                  aria-describedby={d}
                  className="input"
                  value={name}
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
          </>
        ) : (
          <Field label="What stopped the delivery?">
            {(id) => (
              <select id={id} className="select" value={reason} onChange={(e) => setReason(e.target.value)}>
                {reasons.map((r) => (
                  <option key={r} value={r}>
                    {FAILURE_LABEL[r] ?? humanize(r)}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        <Field label={noteRequired ? "Note (required)" : "Note (optional)"}>
          {(id) => (
            <textarea
              id={id}
              className="textarea"
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
        </Field>
        <div className="field">
          <label htmlFor="proof-photo">
            <Camera size={14} aria-hidden style={{ verticalAlign: -2 }} /> Photo (optional)
          </label>
          <input
            id="proof-photo"
            type="file"
            accept="image/jpeg,image/png"
            capture="environment"
            aria-describedby="proof-hint"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              setPhotoErr(null);
              if (!f) return setPhoto(null);
              if (!f.type.startsWith("image/")) return setPhotoErr("Choose a JPEG or PNG image.");
              try {
                setPhoto(await shrinkImage(f, maxBytes));
              } catch (err) {
                setPhotoErr((err as Error).message);
              }
            }}
          />
          <div className="hint" id="proof-hint">
            JPEG or PNG, up to {bytes(maxBytes)}. Larger photos are shrunk on this device first. Only your workspace can
            see it.
          </div>
          {photoErr && <div className="field-error">{photoErr}</div>}
          {preview && (
            <img src={preview} alt="Selected proof" style={{ maxWidth: 160, borderRadius: 8, marginTop: 6 }} />
          )}
        </div>
      </form>
    </Dialog>
  );
}
