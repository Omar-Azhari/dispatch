import { Link, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, Route as RouteIcon } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { ACTIVE, TERMINAL, humanize, km } from "../lib/format";
import { age, dateTime, duration, time, windowLabel } from "../lib/time";
import type { DriverDetail } from "../lib/types";
import { useCanWrite, useMe } from "../app/session";
import { atRisk, freshnessOf, useNow } from "../app/hooks";
import { Avatar, ErrorState, FreshnessTag, SkeletonRows, StatusPill } from "../components/ui";
import { DriverStatus } from "../components/DriverStatus";
import { MapView } from "../components/MapView";
import { AvailabilitySelect } from "./Drivers";

export function DriverDetailPage() {
  const { id = "" } = useParams();
  const me = useMe();
  const canWrite = useCanWrite();
  const now = useNow(10_000);
  const q = useQuery({ queryKey: ["driver", id], queryFn: () => api.get<DriverDetail>(`/api/v1/drivers/${id}`) });
  const s = me.workspace.settings;

  if (q.isPending)
    return (
      <div className="page">
        <SkeletonRows rows={8} />
      </div>
    );
  if (q.isError)
    return (
      <div className="page">
        <Back />
        <ErrorState
          error={q.error}
          onRetry={() => void q.refetch()}
          title={(q.error as ApiError).status === 404 ? "Driver not found" : undefined}
        />
      </div>
    );

  const { driver: d, orders, route, shifts, sync_log } = q.data;
  const f = d.position ? freshnessOf(d.position.recorded_at, s, now) : null;
  const active = orders.filter((o) => ACTIVE.includes(o.status));
  const done = orders.filter((o) => TERMINAL.includes(o.status));

  return (
    <div className="page">
      <Back />
      <div className="page-head">
        <div className="row" style={{ gap: 12 }}>
          <Avatar name={d.display_name} size="lg" stale={f === "stale"} />
          <div>
            <h2>{d.display_name}</h2>
            <div className="row row-wrap" style={{ marginTop: 4, gap: 6 }}>
              <DriverStatus d={d} />
              {d.app_online ? (
                <span className="pill tone-ok">App connected</span>
              ) : (
                <span className="pill tone-neutral">App not connected</span>
              )}
              <span className="muted" style={{ fontSize: 13 }}>
                {d.vehicle ? `${d.vehicle.label} · ${d.vehicle.kind}` : "No vehicle"} · {d.contact_placeholder}
              </span>
            </div>
          </div>
        </div>
        <div className="actions">
          {canWrite && <AvailabilitySelect d={d} />}
          <Link className="btn" to={`/routes?driver=${d.id}`}>
            <RouteIcon size={14} aria-hidden /> Plan route
          </Link>
        </div>
      </div>

      <div className="detail">
        <div className="stack">
          <section className="card" aria-labelledby="act-h">
            <div className="card-head">
              <h3 id="act-h">Active deliveries ({active.length})</h3>
            </div>
            <OrderTable orders={active} now={now} empty="Nothing assigned right now." />
          </section>

          <section className="card" aria-labelledby="rt-h">
            <div className="card-head">
              <h3 id="rt-h">Saved route</h3>
              {route && (
                <span className="muted" style={{ fontSize: 12 }}>
                  v{route.version} · {humanize(route.origin)} · saved {dateTime(route.created_at)}
                </span>
              )}
            </div>
            {!route ? (
              <div className="card-body muted">
                No route saved. <Link to={`/routes?driver=${d.id}`}>Plan one</Link>.
              </div>
            ) : (
              <>
                {route.stale && (
                  <div className="card-body" style={{ paddingBottom: 0 }}>
                    <div className="banner banner-warn">
                      <AlertTriangle size={16} aria-hidden />
                      <div className="grow">
                        This plan is out of date:{" "}
                        {(route.stale_reasons ?? []).map(humanize).join("; ").toLowerCase() || "assignments changed"}.
                        Replan before relying on it.
                      </div>
                    </div>
                  </div>
                )}
                <div className="metric-row" style={{ marginTop: 12 }}>
                  <div>
                    <div className="label">Stops</div>
                    <div className="value">{route.stops.length}</div>
                  </div>
                  <div>
                    <div className="label">Distance (est.)</div>
                    <div className="value">{km(route.total_distance_m)}</div>
                  </div>
                  <div>
                    <div className="label">Duration (est.)</div>
                    <div className="value">{duration(route.total_duration_s)}</div>
                  </div>
                  <div>
                    <div className="label">Not served</div>
                    <div className="value">{route.unassigned?.length ?? 0}</div>
                  </div>
                </div>
                <ol className="stops">
                  {route.stops.map((st) => (
                    <li key={st.stop_id}>
                      <span className={`seq ${st.late ? "is-late" : ""}`}>{st.sequence}</span>
                      <div>
                        <div className="mono">{st.reference}</div>
                        <div className="muted">{st.label}</div>
                      </div>
                      <div className="when">
                        {time(st.arrive_at)}
                        {st.late && <div className="risk">late {duration(st.late_by_s)}</div>}
                      </div>
                    </li>
                  ))}
                </ol>
                <div className="card-body assumptions" style={{ borderTop: "1px solid var(--line)" }}>
                  {route.routing_source.label}. ETAs are estimates, not live.
                </div>
              </>
            )}
          </section>

          <section className="card" aria-labelledby="done-h">
            <div className="card-head">
              <h3 id="done-h">Completed today ({done.length})</h3>
            </div>
            <OrderTable orders={done} now={now} empty="Nothing completed yet." />
          </section>
        </div>

        <div className="stack">
          <div className="detail-map" style={{ height: 260 }}>
            <MapView
              basemap={s.basemap}
              orders={active.map((o) => ({
                id: o.id,
                ref: o.reference,
                lat: o.dropoff.lat,
                lng: o.dropoff.lng,
                status: o.status,
              }))}
              drivers={
                d.position && f
                  ? [{ id: d.id, name: d.display_name, lat: d.position.lat, lng: d.position.lng, freshness: f }]
                  : []
              }
              route={
                route && !route.stale
                  ? {
                      start: {
                        lat: d.shift?.start_lat ?? route.stops[0]?.lat ?? 0,
                        lng: d.shift?.start_lng ?? route.stops[0]?.lng ?? 0,
                      },
                      stops: route.stops.map((x) => ({
                        lat: x.lat,
                        lng: x.lng,
                        seq: x.sequence,
                        late: x.late,
                        ref: x.reference,
                      })),
                    }
                  : null
              }
              fitKey={d.id}
              label={`Map of ${d.display_name}'s active deliveries and last position`}
            />
          </div>

          <section className="card" aria-labelledby="pos-h">
            <div className="card-head">
              <h3 id="pos-h">Position and shift</h3>
            </div>
            <div className="card-body">
              <dl className="dl">
                <dt>Last position</dt>
                <dd>
                  {d.position && f ? (
                    <>
                      <FreshnessTag freshness={f} age={age(d.position.recorded_at, now)} />
                      <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                        {humanize(d.position.source)}
                        {d.position.accuracy_m != null && ` · ±${Math.round(d.position.accuracy_m)} m`}
                      </div>
                    </>
                  ) : (
                    <span className="muted">None shared</span>
                  )}
                </dd>
                <dt>Shift</dt>
                <dd>
                  {d.shift
                    ? `${time(d.shift.starts_at)}–${time(d.shift.ends_at)} · ${humanize(d.shift.status)}`
                    : "None today"}
                </dd>
                <dt>Starts from</dt>
                <dd>{d.shift?.start_label ?? "–"}</dd>
                <dt>Location sharing</dt>
                <dd>
                  {d.shift?.location_mode
                    ? `${humanize(d.shift.location_mode)}, consent ${dateTime(d.shift.location_consent_at)}`
                    : "Not shared. Positions are only accepted during an active shift with consent."}
                </dd>
              </dl>
            </div>
          </section>

          <section className="card" aria-labelledby="sy-h">
            <div className="card-head">
              <h3 id="sy-h">Recent syncs from the driver app</h3>
            </div>
            {sync_log.length === 0 ? (
              <div className="card-body muted">No offline batches received</div>
            ) : (
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">When</th>
                      <th scope="col" className="num">
                        Sent
                      </th>
                      <th scope="col" className="num">
                        Applied
                      </th>
                      <th scope="col" className="num">
                        Repeats
                      </th>
                      <th scope="col" className="num">
                        Conflicts
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {sync_log.slice(0, 10).map((x) => (
                      <tr key={x.created_at + x.device_id}>
                        <td className="tabular nowrap">{dateTime(x.created_at)}</td>
                        <td className="num tabular">{x.received}</td>
                        <td className="num tabular">{x.applied}</td>
                        <td className="num tabular">{x.duplicates}</td>
                        <td className={`num tabular ${x.conflicts ? "risk" : ""}`}>{x.conflicts}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card" aria-labelledby="sh-h">
            <div className="card-head">
              <h3 id="sh-h">Shifts</h3>
            </div>
            <ul className="stops">
              {shifts.map((x) => (
                <li key={x.id} style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
                  <div className="tabular">
                    {dateTime(x.starts_at)}–{time(x.ends_at)}
                  </div>
                  <span className={`pill ${x.status === "active" ? "tone-ok" : "tone-neutral"}`}>
                    {humanize(x.status)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

function Back() {
  return (
    <Link to="/drivers" className="btn btn-ghost btn-sm" style={{ marginBottom: 8, marginLeft: -8 }}>
      <ArrowLeft size={14} aria-hidden /> Drivers
    </Link>
  );
}

function OrderTable({ orders, now, empty }: { orders: DriverDetail["orders"]; now: number; empty: string }) {
  if (orders.length === 0) return <div className="card-body muted">{empty}</div>;
  return (
    <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
      <table className="table">
        <tbody>
          {orders.map((o) => (
            <tr key={o.id}>
              <td>
                <Link className="mono" to={`/orders/${o.id}`}>
                  {o.reference}
                </Link>
              </td>
              <td>
                <StatusPill status={o.status} />
              </td>
              <td className="truncate" style={{ maxWidth: 220 }}>
                {o.dropoff.label}
              </td>
              <td className={`tabular nowrap ${atRisk(o, now) ? "risk" : ""}`}>{windowLabel(o.window)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
