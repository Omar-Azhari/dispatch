import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowDown, ArrowUp, Check, RefreshCw, RotateCcw, Save } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { algorithmLabel, humanize, km } from "../lib/format";
import { duration, time } from "../lib/time";
import type { PlanVariant, RoutePlan, RouteProposal } from "../lib/types";
import { useBoard } from "../app/hooks";
import { useCanWrite, useMe } from "../app/session";
import { useToast } from "../app/toast";
import { Avatar, EmptyState, ErrorState, SkeletonRows, Spinner } from "../components/ui";
import { DriverStatus } from "../components/DriverStatus";
import { MapView } from "../components/MapView";

const UNASSIGNED_LABEL: Record<string, string> = {
  window_unreachable: "Window cannot be reached",
  infeasible_in_sequence: "No feasible position in the sequence",
  window_closed: "Window already closed",
  not_served_by_optimum: "Left out by the exact search",
};

type View = "proposed" | "baseline" | "manual";

export function RoutesPage() {
  const board = useBoard();
  const me = useMe();
  const [params, setParams] = useSearchParams();
  const driverId = params.get("driver");
  const drivers = useMemo(() => board.data?.drivers ?? [], [board.data]);
  useEffect(() => {
    if (!driverId && drivers.length) {
      const first = drivers.find((d) => d.workload.active > 0) ?? drivers[0]!;
      setParams({ driver: first.id }, { replace: true });
    }
  }, [driverId, drivers, setParams]);

  return (
    <div className="planner">
      <aside className="planner-side" aria-label="Drivers">
        <div style={{ padding: "16px 16px 8px" }}>
          <h2 style={{ fontSize: "var(--fs-xl)" }}>Routes</h2>
          <p className="subtle" style={{ fontSize: 13, marginTop: 4 }}>
            Choose a driver to plan the order of their assigned stops.
          </p>
        </div>
        {board.isPending ? (
          <div style={{ padding: 16 }}>
            <SkeletonRows rows={3} />
          </div>
        ) : (
          drivers.map((d) => (
            <button
              key={d.id}
              type="button"
              className="item"
              aria-current={d.id === driverId}
              onClick={() => setParams({ driver: d.id }, { replace: true })}
            >
              <Avatar name={d.display_name} />
              <div className="grow">
                <div className="line1">
                  <strong style={{ fontWeight: 500 }}>{d.display_name}</strong>
                  <DriverStatus d={d} />
                </div>
                <div className="meta">
                  <span>{d.workload.active} active stops</span>
                </div>
              </div>
            </button>
          ))
        )}
      </aside>
      <div className="planner-main">
        {driverId ? (
          <Planner key={driverId} driverId={driverId} basemap={me.workspace.settings.basemap} />
        ) : (
          <EmptyState title="No drivers" />
        )}
      </div>
    </div>
  );
}

function Planner({ driverId, basemap }: { driverId: string; basemap: "openfreemap" | "schematic" }) {
  const canWrite = useCanWrite();
  const qc = useQueryClient();
  const toast = useToast();
  const [view, setView] = useState<View>("proposed");
  const [manualIds, setManualIds] = useState<string[] | null>(null);

  const proposal = useQuery({
    queryKey: ["route-proposal", driverId],
    queryFn: () => api.post<RouteProposal>(`/api/v1/drivers/${driverId}/routes/propose`),
    staleTime: Infinity,
    gcTime: 0,
  });
  const saved = useQuery({
    queryKey: ["routes", driverId],
    queryFn: () => api.get<{ items: RoutePlan[] }>(`/api/v1/drivers/${driverId}/routes`),
  });

  const evaluate = useMutation({
    mutationFn: (ids: string[]) =>
      api.post<PlanVariant>(`/api/v1/drivers/${driverId}/routes/evaluate`, { order_ids: ids }),
    onError: (e) => toast.error("Could not score this order", (e as ApiError).message),
  });
  const save = useMutation({
    mutationFn: (v: { ids: string[]; origin: "proposed" | "manual" }) =>
      api.post<RoutePlan>(`/api/v1/drivers/${driverId}/routes`, { order_ids: v.ids, origin: v.origin }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["routes", driverId] });
      void qc.invalidateQueries({ queryKey: ["driver", driverId] });
      toast.ok(`Route v${r.version} saved and sent to the driver`);
    },
    onError: (e) => toast.error("Route not saved", (e as ApiError).message),
  });

  const p = proposal.data;
  const variant: PlanVariant | undefined = useMemo(() => {
    if (!p) return undefined;
    if (view === "manual" && evaluate.data) return evaluate.data;
    return view === "baseline" ? p.baseline : p.proposed;
  }, [p, view, evaluate.data]);

  if (proposal.isPending)
    return (
      <div className="page">
        <SkeletonRows rows={10} />
      </div>
    );
  if (proposal.isError)
    return (
      <div className="page">
        <ErrorState error={proposal.error} onRetry={() => void proposal.refetch()} />
      </div>
    );
  if (!p || p.stop_count === 0)
    return (
      <div className="page">
        <EmptyState
          title="No stops to plan"
          body="This driver has no assigned deliveries that still need a visit. Assign some from the live board first."
          action={
            <Link className="btn" to="/board">
              Open live board
            </Link>
          }
        />
      </div>
    );

  const stops = variant?.schedule.stops ?? [];
  const currentIds = manualIds ?? p.proposed.order_ids;
  const move = (i: number, d: -1 | 1) => {
    const ids = [...(manualIds ?? stops.map((s) => s.stop_id))];
    const j = i + d;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    setManualIds(ids);
    setView("manual");
    evaluate.mutate(ids);
  };
  const latest = saved.data?.items[0];

  return (
    <div className="page" style={{ maxWidth: 1200 }}>
      <div className="page-head">
        <div>
          <h2>{p.driver_name}</h2>
          <div className="subtle" style={{ fontSize: 13, marginTop: 4 }}>
            {p.stop_count} stops · Start: {p.start.label} at {time(p.start.at)} ({p.start.detail})
          </div>
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn"
            onClick={() => (setManualIds(null), setView("proposed"), void proposal.refetch())}
            disabled={proposal.isFetching}
          >
            {proposal.isFetching ? <Spinner /> : <RefreshCw size={14} aria-hidden />} Recompute
          </button>
          {canWrite && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={save.isPending || view === "baseline" || (view === "manual" && !evaluate.data)}
              onClick={() =>
                save.mutate({
                  ids: view === "manual" ? currentIds : p.proposed.order_ids,
                  origin: view === "manual" ? "manual" : "proposed",
                })
              }
            >
              {save.isPending ? <Spinner /> : <Save size={14} aria-hidden />} Save{" "}
              {view === "manual" ? "manual order" : "proposed route"}
            </button>
          )}
        </div>
      </div>

      <div className="banner banner-info" style={{ marginBottom: 16 }}>
        <div className="grow assumptions" style={{ fontSize: 13 }}>
          <div>
            <strong>{p.assumptions.source.label.replace(/\.+$/, "")}.</strong>{" "}
            {p.assumptions.source.fallback && `Fallback: ${p.assumptions.source.fallback}.`}
          </div>
          <div>{p.assumptions.optimality}</div>
          <div>
            {p.assumptions.window_rule} {p.assumptions.service_rule}
            {p.assumptions.shift_end && ` Shift ends ${time(p.assumptions.shift_end)}.`}{" "}
            {p.assumptions.open_route && "The route ends at the last stop (no return leg)."}
          </div>
        </div>
      </div>

      <div className="compare" style={{ marginBottom: 16 }}>
        <VariantCard
          title="Current order"
          sub="Stops by window start, as they would be done without planning"
          v={p.baseline}
          chosen={view === "baseline"}
          onChoose={() => setView("baseline")}
        />
        <VariantCard
          title="Proposed"
          sub={algorithmLabel(p.proposed.algorithm)}
          v={p.proposed}
          chosen={view === "proposed"}
          onChoose={() => (setView("proposed"), setManualIds(null))}
          baseline={p.baseline}
        />
      </div>
      {view === "manual" && (
        <div className="banner banner-neutral" style={{ marginBottom: 16 }}>
          <div className="grow">
            Showing your manual order
            {evaluate.isPending
              ? " (scoring…)"
              : evaluate.data
                ? `: ${km(evaluate.data.summary.total_distance_m)}, ${evaluate.data.summary.late} late`
                : ""}
            . Manual orders keep every stop and report lateness instead of dropping stops.
          </div>
          <button type="button" className="btn btn-sm" onClick={() => (setManualIds(null), setView("proposed"))}>
            <RotateCcw size={14} aria-hidden /> Back to proposed
          </button>
        </div>
      )}

      <div
        className="grid-2"
        style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 16, alignItems: "start" }}
      >
        <section className="card" aria-labelledby="seq-h">
          <div className="card-head">
            <h3 id="seq-h">Sequence ({view === "baseline" ? "current order" : view})</h3>
          </div>
          <ol className="stops" aria-busy={evaluate.isPending}>
            {stops.map((s, i) => (
              <li key={s.stop_id} style={{ gridTemplateColumns: "26px minmax(0,1fr) auto auto" }}>
                <span className={`seq ${s.late ? "is-late" : ""}`}>{s.sequence}</span>
                <div>
                  <div className="mono">{s.reference}</div>
                  <div className="muted">{s.label}</div>
                  <div className="muted tabular" style={{ fontSize: 12 }}>
                    Window {time(s.window_start)}–{time(s.window_end)} · leg {km(s.leg_distance_m)}
                    {s.wait_s > 60 && ` · waits ${duration(s.wait_s)}`}
                  </div>
                </div>
                <div className="when">
                  <div>{time(s.arrive_at)}</div>
                  {s.late && <div className="risk">late {duration(s.late_by_s)}</div>}
                  {s.past_shift_end && <div className="risk">after shift</div>}
                </div>
                {view !== "baseline" && canWrite ? (
                  <div className="stack-sm" style={{ gap: 2 }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      aria-label={`Move ${s.reference} earlier`}
                      disabled={i === 0}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUp size={14} aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      aria-label={`Move ${s.reference} later`}
                      disabled={i === stops.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown size={14} aria-hidden />
                    </button>
                  </div>
                ) : (
                  <span />
                )}
              </li>
            ))}
          </ol>
          {variant?.unassigned && variant.unassigned.length > 0 && (
            <div style={{ background: "var(--bad-bg)" }}>
              <div className="card-head" style={{ borderTop: "1px solid var(--bad-line)" }}>
                <AlertTriangle size={16} aria-hidden style={{ color: "var(--bad-fg)" }} />
                <h3>Not served ({variant.unassigned.length})</h3>
              </div>
              <ul className="unassigned-list">
                {variant.unassigned.map((u) => (
                  <li key={u.stop_id}>
                    <strong className="mono">{u.reference}</strong> · {UNASSIGNED_LABEL[u.code] ?? humanize(u.code)}
                    <div style={{ marginTop: 2 }}>{u.reason}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
        <div className="stack">
          <div className="route-map">
            <MapView
              basemap={basemap}
              route={{
                start: { lat: p.start.lat, lng: p.start.lng },
                stops: stops.map((s) => ({ lat: s.lat, lng: s.lng, seq: s.sequence, late: s.late, ref: s.reference })),
              }}
              orders={(variant?.unassigned ?? []).flatMap((u) => {
                const o = p.baseline.schedule.stops?.find((x) => x.stop_id === u.stop_id);
                return o
                  ? [{ id: o.stop_id, ref: o.reference, lat: o.lat, lng: o.lng, status: "failed" as const }]
                  : [];
              })}
              fitKey={driverId}
              label={`Map of the ${view} sequence. Red points are stops the plan does not serve.`}
            />
          </div>
          {variant?.steps && variant.steps.length > 0 && (
            <details className="card">
              <summary className="card-head" style={{ cursor: "pointer" }}>
                <h3>How this was computed</h3>
              </summary>
              <ol className="card-body" style={{ margin: 0, paddingLeft: 36, fontSize: 13, display: "grid", gap: 4 }}>
                {variant.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            </details>
          )}
          <section className="card" aria-labelledby="sv-h">
            <div className="card-head">
              <h3 id="sv-h">Saved versions</h3>
            </div>
            {!latest ? (
              <div className="card-body muted">
                Nothing saved yet. The driver sees stops in window order until a route is saved.
              </div>
            ) : (
              <ul className="stops">
                {saved.data!.items.slice(0, 5).map((r) => (
                  <li key={r.id} style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
                    <div>
                      v{r.version} · {humanize(r.origin)} · {r.stops.length} stops · {km(r.total_distance_m)}
                      <div className="muted" style={{ fontSize: 12 }}>
                        {r.created_by ?? "system"}, {time(r.created_at)}
                      </div>
                    </div>
                    {r.status === "active" ? (
                      r.stale ? (
                        <span className="pill tone-warn">Out of date</span>
                      ) : (
                        <span className="pill tone-ok">
                          <Check size={12} aria-hidden /> Active
                        </span>
                      )
                    ) : (
                      <span className="pill tone-neutral">{humanize(r.status)}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function VariantCard({
  title,
  sub,
  v,
  chosen,
  onChoose,
  baseline,
}: {
  title: string;
  sub: string;
  v: PlanVariant;
  chosen: boolean;
  onChoose: () => void;
  baseline?: PlanVariant;
}) {
  const s = v.summary;
  const dDist = baseline ? s.total_distance_m - baseline.summary.total_distance_m : 0;
  return (
    <section className={`card ${chosen ? "is-chosen" : ""}`} aria-label={title}>
      <div className="card-head">
        <div>
          <h3>{title}</h3>
          <div className="muted" style={{ fontSize: 12 }}>
            {sub}
          </div>
        </div>
        <div className="actions">
          <button type="button" className="btn btn-sm" aria-pressed={chosen} onClick={onChoose}>
            {chosen ? "Showing" : "Show"}
          </button>
        </div>
      </div>
      <div className="metric-row">
        <div>
          <div className="label">Served</div>
          <div className="value">{s.served}</div>
        </div>
        <div>
          <div className="label">Late</div>
          <div className={`value ${s.late ? "risk" : ""}`}>{s.late}</div>
        </div>
        <div>
          <div className="label">Distance (est.)</div>
          <div className="value">
            {km(s.total_distance_m)}
            {baseline && Math.abs(dDist) >= 50 && (
              <small
                className={dDist < 0 ? "delta-good" : "delta-bad"}
                style={{ display: "block", fontSize: 12, fontWeight: 500 }}
              >
                {dDist < 0 ? "−" : "+"}
                {km(Math.abs(dDist))}
              </small>
            )}
          </div>
        </div>
        <div>
          <div className="label">Finishes</div>
          <div className={`value ${s.shift_overrun ? "risk" : ""}`}>{time(s.end_at)}</div>
        </div>
      </div>
      <div className="card-body" style={{ fontSize: 13 }}>
        {s.unassigned > 0 ? (
          <span className="risk">{s.unassigned} not served (reasons below)</span>
        ) : s.shift_overrun ? (
          <span className="risk">Runs past the end of the shift</span>
        ) : s.late > 0 ? (
          <span className="risk">Every stop visited, {s.late} after its window</span>
        ) : (
          <span className="muted">All stops served inside their windows and the shift</span>
        )}
      </div>
    </section>
  );
}
