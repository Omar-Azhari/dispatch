import { useState } from "react";
import { Link, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Ban, Pencil, RotateCcw, UserMinus } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { CANCEL_LABEL, FAILURE_LABEL, STATUS_LABEL, STATUS_MAP_COLOR, bytes, humanize } from "../lib/format";
import { dateTime, time, windowLabel } from "../lib/time";
import type { Board, Order, OrderDetail, TimelineEntry } from "../lib/types";
import { useCanWrite, useMe } from "../app/session";
import { useToast } from "../app/toast";
import { atRisk, freshnessOf, useNow } from "../app/hooks";
import {
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  PriorityTag,
  SkeletonRows,
  Spinner,
  StatusPill,
} from "../components/ui";
import { MapView } from "../components/MapView";
import { AssignPanel } from "../components/AssignPanel";
import { ConflictCard } from "../components/ConflictCard";
import { OrderFormDialog } from "../components/OrderForm";

type Action = "unassign" | "cancel" | "requeue";

const SOURCE_LABEL: Record<string, string> = {
  driver_app: "driver app",
  driver_web: "driver web",
  system: "system",
  simulator: "simulator",
};

export function OrderDetailPage() {
  const { id = "" } = useParams();
  const me = useMe();
  const canWrite = useCanWrite();
  const now = useNow(15_000);
  const [editing, setEditing] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["order", id], queryFn: () => api.get<OrderDetail>(`/api/v1/orders/${id}`) });
  const board = qc.getQueryData<Board>(["board"]);

  if (q.isPending)
    return (
      <div className="page">
        <SkeletonRows rows={10} />
      </div>
    );
  if (q.isError)
    return (
      <div className="page">
        <BackLink />
        <ErrorState
          error={q.error}
          onRetry={() => void q.refetch()}
          title={(q.error as ApiError).status === 404 ? "Delivery not found" : undefined}
        />
      </div>
    );

  const d = q.data;
  const o = d.order;
  const a = d.allowed_actions;
  const driver = o.assigned_driver ? board?.drivers.find((x) => x.id === o.assigned_driver!.id) : undefined;
  const settings = me.workspace.settings;

  return (
    <div className="page">
      <BackLink />
      <div className="page-head">
        <div>
          <div className="row" style={{ gap: 10 }}>
            <h2 className="mono">{o.reference}</h2>
            <StatusPill status={o.status} />
            <PriorityTag priority={o.priority} />
          </div>
          <div className="subtle" style={{ marginTop: 4 }}>
            {o.dropoff.label}
          </div>
        </div>
        {canWrite && (
          <div className="actions">
            {a.edit && (
              <button type="button" className="btn" onClick={() => setEditing(true)}>
                <Pencil size={14} aria-hidden /> Edit
              </button>
            )}
            {a.unassign && (
              <button type="button" className="btn" onClick={() => setAction("unassign")}>
                <UserMinus size={14} aria-hidden /> Unassign
              </button>
            )}
            {a.requeue && (
              <button type="button" className="btn" onClick={() => setAction("requeue")}>
                <RotateCcw size={14} aria-hidden /> Requeue
              </button>
            )}
            {a.cancel && (
              <button type="button" className="btn btn-danger" onClick={() => setAction("cancel")}>
                <Ban size={14} aria-hidden /> Cancel delivery
              </button>
            )}
          </div>
        )}
      </div>

      {d.conflicts.filter((c) => !c.resolved_at).length > 0 && (
        <div className="stack-sm" style={{ marginBottom: 16 }}>
          {d.conflicts
            .filter((c) => !c.resolved_at)
            .map((c) => (
              <ConflictCard key={c.id} c={c} canWrite={canWrite} />
            ))}
        </div>
      )}

      <div className="detail">
        <div className="stack">
          <section className="card" aria-labelledby="sum-h">
            <div className="card-head">
              <h3 id="sum-h">Delivery</h3>
            </div>
            <div className="card-body">
              <dl className="dl">
                <dt>Window</dt>
                <dd className={`tabular ${atRisk(o, now) ? "risk" : ""}`}>
                  {windowLabel(o.window)}
                  {atRisk(o, now) && " · at risk"}
                </dd>
                <dt>Service time</dt>
                <dd>{o.service_minutes} min</dd>
                <dt>Driver</dt>
                <dd>
                  {o.assigned_driver ? (
                    <Link to={`/drivers/${o.assigned_driver.id}`}>{o.assigned_driver.display_name}</Link>
                  ) : (
                    <span className="muted">Unassigned</span>
                  )}
                </dd>
                <dt>Zone</dt>
                <dd>{o.zone ? `${o.zone.code} · ${o.zone.name}` : "–"}</dd>
                <dt>Coordinates</dt>
                <dd className="tabular">
                  {o.dropoff.lat.toFixed(5)}, {o.dropoff.lng.toFixed(5)} <span className="muted">(fictional)</span>
                </dd>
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
                <dt>Attempt</dt>
                <dd className="tabular">{o.attempt}</dd>
                {o.delivered_at && (
                  <>
                    <dt>Delivered</dt>
                    <dd className="tabular">
                      {dateTime(o.delivered_at)} {o.on_time === true && <span className="pill tone-ok">On time</span>}
                      {o.on_time === false && <span className="pill tone-warn">Late</span>}
                    </dd>
                  </>
                )}
                {o.status === "failed" && (
                  <>
                    <dt>Failed</dt>
                    <dd>
                      {FAILURE_LABEL[o.failure_reason ?? ""] ?? humanize(o.failure_reason)} at {time(o.failed_at)}
                      {o.failure_note && <div className="muted">“{o.failure_note}”</div>}
                    </dd>
                  </>
                )}
                {o.status === "cancelled" && (
                  <>
                    <dt>Cancelled</dt>
                    <dd>
                      {CANCEL_LABEL[o.cancel_reason ?? ""] ?? humanize(o.cancel_reason)} at {dateTime(o.cancelled_at)}
                    </dd>
                  </>
                )}
                <dt>Version</dt>
                <dd className="tabular muted">v{o.version}</dd>
              </dl>
            </div>
          </section>

          <section className="card" aria-labelledby="tl-h">
            <div className="card-head">
              <h3 id="tl-h">Timeline</h3>
              <span className="muted" style={{ fontSize: 12 }}>
                Driver-side times are when the action happened on the device
              </span>
            </div>
            <div className="card-body">
              {d.timeline.length === 0 ? <p className="muted">No events yet</p> : <Timeline items={d.timeline} />}
            </div>
          </section>

          <section className="card" aria-labelledby="as-h">
            <div className="card-head">
              <h3 id="as-h">Assignment history</h3>
            </div>
            {d.assignments.length === 0 ? (
              <div className="card-body muted">Never assigned</div>
            ) : (
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Driver</th>
                      <th scope="col">Assigned</th>
                      <th scope="col">By</th>
                      <th scope="col">Ended</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.assignments.map((x) => (
                      <tr key={x.assigned_at + x.driver_id}>
                        <td>{x.driver_name}</td>
                        <td className="tabular nowrap">{dateTime(x.assigned_at)}</td>
                        <td>{x.assigned_by ?? "–"}</td>
                        <td className="tabular">
                          {x.ended_at ? (
                            `${dateTime(x.ended_at)} · ${humanize(x.end_reason)}`
                          ) : (
                            <span className="pill tone-info">Current</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card" aria-labelledby="au-h">
            <div className="card-head">
              <h3 id="au-h">Audit</h3>
            </div>
            <div className="card-body">
              {d.audit.length === 0 ? (
                <p className="muted">No audit entries</p>
              ) : (
                <ul className="timeline">
                  {d.audit.map((x) => (
                    <li key={x.id}>
                      <span className="tl-dot" aria-hidden />
                      <div>{x.summary}</div>
                      <div className="tl-meta">
                        {dateTime(x.created_at)} · {x.actor_name ?? "system"}
                        {x.actor_role ? ` (${x.actor_role})` : ""} · {x.action}
                        {x.correlation_id && <span className="mono"> · req {x.correlation_id.slice(0, 8)}</span>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </div>

        <div className="stack">
          <div className="detail-map">
            <MapView
              basemap={settings.basemap}
              orders={[{ id: o.id, ref: o.reference, lat: o.dropoff.lat, lng: o.dropoff.lng, status: o.status }]}
              drivers={
                driver?.position
                  ? [
                      {
                        id: driver.id,
                        name: driver.display_name,
                        lat: driver.position.lat,
                        lng: driver.position.lng,
                        freshness: freshnessOf(driver.position.recorded_at, settings, now),
                      },
                    ]
                  : []
              }
              selectedOrderId={o.id}
              fitKey={o.id}
              label={`Map showing ${o.reference}${driver ? ` and ${driver.display_name}` : ""}`}
            />
          </div>

          {canWrite && (a.assign || a.reassign) && (
            <section className="card" aria-labelledby="asg-h">
              <div className="card-head">
                <h3 id="asg-h">{o.assigned_driver ? "Reassign" : "Assign"}</h3>
              </div>
              <div className="card-body">
                <AssignPanel order={o} />
              </div>
            </section>
          )}

          <section className="card" aria-labelledby="pr-h">
            <div className="card-head">
              <h3 id="pr-h">Proof of delivery</h3>
            </div>
            <div className="card-body">
              {d.proofs.length === 0 ? (
                <EmptyState
                  title="No proof uploaded"
                  body="Drivers can attach a photo (JPEG, PNG or WebP). Files are private to this workspace."
                />
              ) : (
                <div className="proofs">
                  {d.proofs.map((p) => (
                    <a
                      key={p.id}
                      href={p.url}
                      target="_blank"
                      rel="noreferrer"
                      title={`${humanize(p.kind)} · ${bytes(p.size_bytes)} · ${dateTime(p.created_at)}`}
                    >
                      <img
                        src={p.url}
                        alt={`${humanize(p.kind)} proof uploaded ${dateTime(p.created_at)}`}
                        loading="lazy"
                      />
                    </a>
                  ))}
                </div>
              )}
            </div>
          </section>

          {d.conflicts.some((c) => c.resolved_at) && (
            <section className="card" aria-labelledby="rc-h">
              <div className="card-head">
                <h3 id="rc-h">Resolved conflicts</h3>
              </div>
              <div className="card-body stack-sm">
                {d.conflicts
                  .filter((c) => c.resolved_at)
                  .map((c) => (
                    <ConflictCard key={c.id} c={c} canWrite={false} />
                  ))}
              </div>
            </section>
          )}
        </div>
      </div>

      {editing && <OrderFormDialog order={o} settings={settings} onClose={() => setEditing(false)} />}
      {action && <ActionDialog order={o} action={action} onClose={() => setAction(null)} />}
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/orders" className="btn btn-ghost btn-sm" style={{ marginBottom: 8, marginLeft: -8 }}>
      <ArrowLeft size={14} aria-hidden /> Orders
    </Link>
  );
}

function Timeline({ items }: { items: TimelineEntry[] }) {
  return (
    <ul className="timeline">
      {items.map((t) => (
        <li key={t.id}>
          <span
            className="tl-dot"
            aria-hidden
            style={t.to_status ? { background: STATUS_MAP_COLOR[t.to_status] } : undefined}
          />
          <div>
            <strong style={{ fontWeight: 500 }}>{t.to_status ? STATUS_LABEL[t.to_status] : humanize(t.kind)}</strong>
            {t.from_status && t.to_status && (
              <span className="muted"> from {STATUS_LABEL[t.from_status].toLowerCase()}</span>
            )}
            {t.reason && <span> · {FAILURE_LABEL[t.reason] ?? CANCEL_LABEL[t.reason] ?? humanize(t.reason)}</span>}
          </div>
          {t.note && <div className="muted">“{t.note}”</div>}
          <div className="tl-meta">
            {dateTime(t.occurred_at)} · {t.driver_name ?? t.actor_name ?? "system"} ({t.actor_role})
            {t.source !== "dashboard" && ` · via ${SOURCE_LABEL[t.source] ?? humanize(t.source)}`}
            {t.recorded_at !== t.occurred_at &&
              Math.abs(+new Date(t.recorded_at) - +new Date(t.occurred_at)) > 60_000 && (
                <> · synced {dateTime(t.recorded_at)}</>
              )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function ActionDialog({ order, action, onClose }: { order: Order; action: Action; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [reason, setReason] = useState(action === "cancel" ? "customer_request" : "");
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: () =>
      api.post<Order>(`/api/v1/orders/${order.id}/${action}`, { expected_version: order.version, reason, note }),
    onSuccess: (o) => {
      void qc.invalidateQueries({ queryKey: ["order", o.id] });
      void qc.invalidateQueries({ queryKey: ["board"] });
      void qc.invalidateQueries({ queryKey: ["orders"] });
      toast.ok(
        `${o.reference}: ${action === "cancel" ? "cancelled" : action === "unassign" ? "unassigned" : "back in the queue"}`,
      );
      onClose();
    },
    onError: (e) => {
      const x = e as ApiError;
      setErr(
        x.code === "version_conflict"
          ? "This delivery changed while the dialog was open. Close it to load the latest version."
          : x.message,
      );
    },
  });
  const title =
    action === "cancel"
      ? `Cancel ${order.reference}`
      : action === "unassign"
        ? `Unassign ${order.reference}`
        : `Requeue ${order.reference}`;
  const body =
    action === "cancel"
      ? "The delivery is closed and removed from any driver's list. This cannot be undone."
      : action === "unassign"
        ? `${order.assigned_driver?.display_name ?? "The driver"} loses the delivery and it returns to the queue. If they act on it offline, that action becomes a conflict for review.`
        : "Puts a failed delivery back in the queue as a new attempt.";
  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Keep as is
          </button>
          <button
            type="button"
            className={`btn ${action === "cancel" ? "btn-danger" : "btn-primary"}`}
            disabled={m.isPending || (action === "cancel" && reason === "other" && !note.trim())}
            onClick={() => m.mutate()}
          >
            {m.isPending && <Spinner />}{" "}
            {action === "cancel" ? "Cancel delivery" : action === "unassign" ? "Unassign" : "Requeue"}
          </button>
        </>
      }
    >
      <div className="stack">
        <p>{body}</p>
        {err && (
          <div className="banner banner-bad" role="alert">
            {err}
          </div>
        )}
        {action === "cancel" && (
          <Field label="Reason">
            {(id) => (
              <select id={id} className="select" value={reason} onChange={(e) => setReason(e.target.value)}>
                {Object.entries(CANCEL_LABEL).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {action === "unassign" && (
          <Field label="Reason (optional)">
            {(id) => (
              <input
                id={id}
                className="input"
                value={reason}
                maxLength={200}
                onChange={(e) => setReason(e.target.value)}
              />
            )}
          </Field>
        )}
        <Field label={action === "cancel" && reason === "other" ? "Note (required for Other)" : "Note (optional)"}>
          {(id) => (
            <textarea
              id={id}
              className="textarea"
              value={note}
              maxLength={500}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}
