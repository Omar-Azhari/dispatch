import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { humanize } from "../lib/format";
import { dateTime } from "../lib/time";
import type { Meta, NotificationRow, Workspace } from "../lib/types";
import { useCanWrite, useMe } from "../app/session";
import { useToast } from "../app/toast";
import { Dialog, ErrorState, Field, SkeletonRows, Spinner } from "../components/ui";

interface Ops {
  hub: Record<string, number>;
  relay: { leader: boolean; published: number; errors: number; last_error: string; last_lag_ms: number };
  notifications: { delivered: number; retried: number; failed: number };
  retention: { deleted_rows: number; last_run_unix: number };
  broker: string;
}

export function SettingsPage() {
  const me = useMe();
  const canWrite = useCanWrite();
  return (
    <div className="page" style={{ maxWidth: 1080 }}>
      <div className="page-head">
        <div>
          <h2>Settings</h2>
          <div className="subtle" style={{ fontSize: 13, marginTop: 4 }}>
            {me.workspace.name} · {me.workspace.timezone}
          </div>
        </div>
      </div>
      <div className="stack">
        <RoutingCard ws={me.workspace} canWrite={canWrite} />
        <SystemCard />
        <NotificationsCard />
        {me.demo_mode && canWrite && <DemoCard />}
      </div>
    </div>
  );
}

function RoutingCard({ ws, canWrite }: { ws: Workspace; canWrite: boolean }) {
  const s = ws.settings;
  const [speed, setSpeed] = useState(String(s.speed_kmh));
  const [detour, setDetour] = useState(String(s.detour_factor));
  const [stale, setStale] = useState(String(Math.round(s.stale_after_s / 60)));
  const [basemap, setBasemap] = useState(s.basemap);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const qc = useQueryClient();
  const toast = useToast();
  const m = useMutation({
    mutationFn: () =>
      api.patch<Workspace>("/api/v1/settings", {
        speed_kmh: Number(speed),
        detour_factor: Number(detour),
        stale_after_s: Math.round(Number(stale) * 60),
        basemap,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["me"] });
      void qc.invalidateQueries({ queryKey: ["board"] });
      toast.ok("Settings saved");
      setErrors({});
    },
    onError: (e) => {
      setErrors((e as ApiError).fields);
      toast.error("Settings not saved", (e as ApiError).message);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    m.mutate();
  };
  return (
    <section className="card" aria-labelledby="rt-h">
      <div className="card-head">
        <h3 id="rt-h">Routing estimates and map</h3>
      </div>
      <form className="card-body stack" onSubmit={submit}>
        <p className="subtle" style={{ fontSize: 13 }}>
          No road routing service is configured, so travel is estimated as straight-line distance × detour factor at an
          average speed. Every ETA in the app says so. These values are assumptions, not measurements.
        </p>
        <div className="form-grid">
          <Field label="Average speed (km/h)" hint="5–80" error={errors.speed_kmh}>
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                className="input tabular"
                inputMode="decimal"
                value={speed}
                disabled={!canWrite}
                onChange={(e) => setSpeed(e.target.value)}
              />
            )}
          </Field>
          <Field
            label="Detour factor"
            hint="1.0–2.0. Straight-line distance is multiplied by this."
            error={errors.detour_factor}
          >
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                className="input tabular"
                inputMode="decimal"
                value={detour}
                disabled={!canWrite}
                onChange={(e) => setDetour(e.target.value)}
              />
            )}
          </Field>
          <Field
            label="Position is stale after (minutes)"
            hint="The map marks drivers whose last fix is older than this."
            error={errors.stale_after_s}
          >
            {(id, d) => (
              <input
                id={id}
                aria-describedby={d}
                className="input tabular"
                inputMode="numeric"
                value={stale}
                disabled={!canWrite}
                onChange={(e) => setStale(e.target.value)}
              />
            )}
          </Field>
          <Field
            label="Basemap"
            hint="OpenFreeMap tiles (© OpenStreetMap contributors) or a schematic grid with no third-party requests."
            error={errors.basemap}
          >
            {(id, d) => (
              <select
                id={id}
                aria-describedby={d}
                className="select"
                value={basemap}
                disabled={!canWrite}
                onChange={(e) => setBasemap(e.target.value as typeof basemap)}
              >
                <option value="openfreemap">OpenFreeMap (street map)</option>
                <option value="schematic">Schematic (offline)</option>
              </select>
            )}
          </Field>
        </div>
        {canWrite && (
          <div>
            <button type="submit" className="btn btn-primary" disabled={m.isPending}>
              {m.isPending && <Spinner />} Save settings
            </button>
          </div>
        )}
      </form>
    </section>
  );
}

function SystemCard() {
  const meta = useQuery({ queryKey: ["meta"], queryFn: () => api.get<Meta>("/api/v1/meta") });
  const ops = useQuery({ queryKey: ["ops"], queryFn: () => api.get<Ops>("/api/v1/ops"), refetchInterval: 10_000 });
  return (
    <section className="card" aria-labelledby="sys-h">
      <div className="card-head">
        <h3 id="sys-h">System</h3>
        <span className="muted" style={{ fontSize: 12 }}>
          Counters since this API process started
        </span>
      </div>
      <div className="card-body">
        {ops.isPending || meta.isPending ? (
          <SkeletonRows rows={4} />
        ) : ops.isError ? (
          <ErrorState error={ops.error} onRetry={() => void ops.refetch()} />
        ) : (
          <dl className="dl" style={{ gridTemplateColumns: "200px minmax(0,1fr)" }}>
            <dt>Routing</dt>
            <dd>{meta.data?.routing}</dd>
            <dt>Event broker</dt>
            <dd>{humanize(ops.data.broker)}</dd>
            <dt>Proof storage</dt>
            <dd>{meta.data?.storage}</dd>
            <dt>Realtime clients</dt>
            <dd className="tabular">
              {Object.entries(ops.data.hub)
                .map(([k, v]) => `${humanize(k)} ${v}`)
                .join(" · ")}
            </dd>
            <dt>Outbox relay</dt>
            <dd className="tabular">
              {ops.data.relay.leader ? "Leader" : "Standby"} · {ops.data.relay.published} published ·{" "}
              {ops.data.relay.errors} errors · last lag {ops.data.relay.last_lag_ms} ms
              {ops.data.relay.last_error && <div className="risk">{ops.data.relay.last_error}</div>}
            </dd>
            <dt>Notifications</dt>
            <dd className="tabular">
              {ops.data.notifications.delivered} delivered · {ops.data.notifications.retried} retried ·{" "}
              {ops.data.notifications.failed} failed
            </dd>
            <dt>Retention</dt>
            <dd className="tabular">
              {ops.data.retention.deleted_rows} rows removed
              {ops.data.retention.last_run_unix > 0 &&
                ` · last run ${dateTime(new Date(ops.data.retention.last_run_unix * 1000))}`}
            </dd>
          </dl>
        )}
      </div>
    </section>
  );
}

function NotificationsCard() {
  const q = useQuery({
    queryKey: ["notifications-log"],
    queryFn: () => api.get<{ items: NotificationRow[] }>("/api/v1/notifications/log"),
  });
  return (
    <section className="card" aria-labelledby="nt-h">
      <div className="card-head">
        <h3 id="nt-h">Driver notifications</h3>
        <span className="muted" style={{ fontSize: 12 }}>
          In-app only. No email, SMS or push provider is configured.
        </span>
      </div>
      {q.isPending ? (
        <div className="card-body">
          <SkeletonRows rows={3} />
        </div>
      ) : q.isError ? (
        <div className="card-body">
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        </div>
      ) : q.data.items.length === 0 ? (
        <div className="card-body muted">Nothing sent yet</div>
      ) : (
        <div className="table-wrap" style={{ border: 0, borderRadius: 0, maxHeight: 320 }}>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Created</th>
                <th scope="col">To</th>
                <th scope="col">Message</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">
                  Attempts
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((n) => (
                <tr key={n.id}>
                  <td className="tabular nowrap">{dateTime(n.created_at)}</td>
                  <td>{n.recipient}</td>
                  <td>{n.title}</td>
                  <td>
                    <span
                      className={`pill ${n.status === "delivered" ? "tone-ok" : n.status === "failed" ? "tone-bad" : "tone-info"}`}
                    >
                      {humanize(n.status)}
                    </span>
                    {n.last_error && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {n.last_error}
                      </div>
                    )}
                  </td>
                  <td className="num tabular">{n.attempts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function DemoCard() {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const m = useMutation({
    mutationFn: () => api.post("/api/v1/demo/reset"),
    onSuccess: () => {
      void qc.invalidateQueries();
      toast.ok("Demo data reset");
      setOpen(false);
    },
    onError: (e) => toast.error("Reset failed", (e as ApiError).message),
  });
  return (
    <section className="card" aria-labelledby="demo-h">
      <div className="card-head">
        <h3 id="demo-h">Demo data</h3>
      </div>
      <div className="card-body row between row-wrap">
        <p className="subtle" style={{ fontSize: 13, maxWidth: 560 }}>
          Restores the synthetic Northside and Bayside workspaces to their starting state for today: drivers, shifts and
          deliveries. Stops the simulator. Only available in demo mode.
        </p>
        <button type="button" className="btn btn-danger" onClick={() => setOpen(true)}>
          <RotateCcw size={14} aria-hidden /> Reset demo data
        </button>
      </div>
      {open && (
        <Dialog
          open
          title="Reset demo data?"
          onClose={() => setOpen(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-danger" disabled={m.isPending} onClick={() => m.mutate()}>
                {m.isPending && <Spinner />} Reset everything
              </button>
            </>
          }
        >
          <p>
            Every delivery, route, conflict and audit entry in the demo workspaces is replaced with fresh seed data.
            This cannot be undone.
          </p>
        </Dialog>
      )}
    </section>
  );
}
