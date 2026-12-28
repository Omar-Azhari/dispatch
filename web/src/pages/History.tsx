import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Download, Table2 } from "lucide-react";
import { api, qs } from "../lib/api";
import { FAILURE_LABEL, humanize, km, pct } from "../lib/format";
import { dateTime, isoDay } from "../lib/time";
import type { DayStats, HistoryPage as HistoryPageT, Report } from "../lib/types";
import { EmptyState, ErrorState, SkeletonRows } from "../components/ui";

// Chart colours: delivered and failed. Checked with the dataviz palette validator on #ffffff
// (lightness, chroma, adjacent CVD ΔE 8.3, normal-vision ΔE 30.5, 3:1 contrast: all pass).
const C_DELIVERED = "#1d6b3f";
const C_FAILED = "#e8590c";

function shiftDay(day: string, delta: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

const RANGES = [
  { id: "1", label: "Today", days: 1 },
  { id: "7", label: "7 days", days: 7 },
  { id: "14", label: "14 days", days: 14 },
  { id: "30", label: "30 days", days: 30 },
];

export function HistoryPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "audit" ? "audit" : "report";
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2>History</h2>
          <div className="subtle" style={{ fontSize: 13, marginTop: 4 }}>
            Outcomes from recorded events in this workspace, and the audit trail of every change. Demo data is
            synthetic.
          </div>
        </div>
      </div>
      <div className="tabs" role="tablist" style={{ marginBottom: 16 }}>
        <button
          role="tab"
          type="button"
          aria-selected={tab === "report"}
          onClick={() => setParams({}, { replace: true })}
        >
          Report
        </button>
        <button
          role="tab"
          type="button"
          aria-selected={tab === "audit"}
          onClick={() => setParams({ tab: "audit" }, { replace: true })}
        >
          Audit log
        </button>
      </div>
      <div role="tabpanel">{tab === "report" ? <ReportView /> : <AuditView />}</div>
    </div>
  );
}

function ReportView() {
  const [range, setRange] = useState("7");
  const days = RANGES.find((r) => r.id === range)!.days;
  const to = isoDay();
  const from = shiftDay(to, -(days - 1));
  const [table, setTable] = useState(false);
  const q = useQuery({
    queryKey: ["report", from, to],
    queryFn: () => api.get<Report>(`/api/v1/reports/summary${qs({ from, to })}`),
  });

  return (
    <div className="stack">
      <div className="row row-wrap between">
        <div className="seg" role="group" aria-label="Date range">
          {RANGES.map((r) => (
            <button key={r.id} type="button" aria-pressed={range === r.id} onClick={() => setRange(r.id)}>
              {r.label}
            </button>
          ))}
        </div>
        <a className="btn" href={`/api/v1/reports/orders.csv${qs({ from, to })}`} download>
          <Download size={14} aria-hidden /> Export orders CSV
        </a>
      </div>
      {q.isPending ? (
        <div className="card card-pad">
          <SkeletonRows rows={6} />
        </div>
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <>
          <div
            className="kpis"
            style={{
              gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
              border: "1px solid var(--line)",
              borderRadius: "var(--r-lg)",
              overflow: "hidden",
            }}
          >
            <Kpi label="Delivered" value={q.data.totals.delivered} />
            <Kpi label="Failed attempts" value={q.data.totals.failed} />
            <Kpi
              label="On time"
              value={pct(q.data.totals.on_time_pct)}
              sub={`${q.data.totals.on_time} of ${q.data.totals.delivered}`}
            />
            <Kpi label="Offline conflicts" value={q.data.conflicts} />
          </div>

          <section className="card" aria-labelledby="by-day-h">
            <div className="card-head">
              <h3 id="by-day-h">Outcomes by day</h3>
              <div className="actions">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  aria-pressed={table}
                  onClick={() => setTable((t) => !t)}
                >
                  <Table2 size={14} aria-hidden /> {table ? "Show chart" : "Show table"}
                </button>
              </div>
            </div>
            <div className="card-body">
              {q.data.by_day.every((d) => d.delivered + d.failed === 0) ? (
                <EmptyState title="No completed deliveries in this range" />
              ) : table ? (
                <DayTable rows={q.data.by_day} />
              ) : (
                <DailyChart rows={q.data.by_day} />
              )}
            </div>
          </section>

          <div className="grid-2" style={{ display: "grid", gap: 16, alignItems: "start" }}>
            <section className="card" aria-labelledby="drv-h">
              <div className="card-head">
                <h3 id="drv-h">By driver</h3>
              </div>
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Driver</th>
                      <th scope="col" className="num">
                        Delivered
                      </th>
                      <th scope="col" className="num">
                        Failed
                      </th>
                      <th scope="col" className="num">
                        On time
                      </th>
                      <th scope="col" className="num" title={q.data.definitions.planned_distance}>
                        Planned (est.)
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.by_driver.map((d) => (
                      <tr key={d.driver_id}>
                        <td>
                          <Link to={`/drivers/${d.driver_id}`}>{d.display_name}</Link>
                        </td>
                        <td className="num tabular">{d.delivered}</td>
                        <td className="num tabular">{d.failed}</td>
                        <td className="num tabular">{pct(d.on_time_pct)}</td>
                        <td className="num tabular">{d.planned_distance_m ? km(d.planned_distance_m) : "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
            <section className="card" aria-labelledby="fr-h">
              <div className="card-head">
                <h3 id="fr-h">Failure reasons</h3>
              </div>
              <div className="card-body">
                {q.data.failure_reasons.length === 0 ? (
                  <p className="muted">No failed attempts in this range.</p>
                ) : (
                  <FailureBars rows={q.data.failure_reasons} />
                )}
              </div>
            </section>
          </div>

          <details className="card">
            <summary className="card-head" style={{ cursor: "pointer" }}>
              <h3>How these numbers are counted</h3>
            </summary>
            <dl className="card-body dl" style={{ gridTemplateColumns: "160px minmax(0,1fr)" }}>
              {Object.entries(q.data.definitions).map(([k, v]) => (
                <div key={k} style={{ display: "contents" }}>
                  <dt>{humanize(k)}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
              <dt>Range</dt>
              <dd>
                {q.data.from} to {q.data.to} ({q.data.timezone}). Generated {dateTime(q.data.generated_at)}.
              </dd>
            </dl>
          </details>
        </>
      )}
    </div>
  );
}

function Kpi({ label, value, sub }: { label: string; value: number | string; sub?: string }) {
  return (
    <div className="kpi">
      <div className="label">{label}</div>
      <div className="value">
        {value}
        {sub && <small>{sub}</small>}
      </div>
    </div>
  );
}

function dayLabel(d: string, compact: boolean) {
  const dt = new Date(`${d}T12:00:00Z`);
  return new Intl.DateTimeFormat(
    "en-AU",
    compact ? { day: "numeric", timeZone: "UTC" } : { weekday: "short", day: "numeric", timeZone: "UTC" },
  ).format(dt);
}

/** Stacked columns (delivered below, failed above) with a per-column hover tooltip. */
function DailyChart({ rows }: { rows: DayStats[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 720;
  const H = 220;
  const pad = { l: 32, r: 8, t: 12, b: 28 };
  const max = Math.max(1, ...rows.map((r) => r.delivered + r.failed));
  const step = max <= 5 ? 1 : max <= 10 ? 2 : max <= 25 ? 5 : 10;
  const top = Math.ceil(max / step) * step;
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step);
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const slot = iw / rows.length;
  const bw = Math.min(28, slot * 0.6);
  const y = (v: number) => pad.t + ih - (v / top) * ih;
  const compact = rows.length > 14;
  const h = hover !== null ? rows[hover] : null;
  return (
    <div>
      <div className="row" style={{ gap: 16, fontSize: 12, marginBottom: 8 }} aria-hidden>
        <span className="row" style={{ gap: 6 }}>
          <i style={{ width: 10, height: 10, borderRadius: 2, background: C_DELIVERED, display: "inline-block" }} />{" "}
          Delivered
        </span>
        <span className="row" style={{ gap: 6 }}>
          <i style={{ width: 10, height: 10, borderRadius: 2, background: C_FAILED, display: "inline-block" }} /> Failed
          attempt
        </span>
      </div>
      <div style={{ position: "relative" }}>
        <svg
          className="chart"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`Deliveries per day. ${rows.map((r) => `${r.date}: ${r.delivered} delivered, ${r.failed} failed`).join("; ")}`}
        >
          <g className="grid">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} />
                <text x={pad.l - 8} y={y(t) + 4} textAnchor="end">
                  {t}
                </text>
              </g>
            ))}
          </g>
          {rows.map((r, i) => {
            const cx = pad.l + slot * i + slot / 2;
            const x = cx - bw / 2;
            const dTop = y(r.delivered);
            const fTop = y(r.delivered + r.failed);
            const gap = r.delivered && r.failed ? 2 : 0;
            return (
              <g key={r.date} opacity={hover === null || hover === i ? 1 : 0.55}>
                {r.delivered > 0 && <Column x={x} w={bw} y0={y(0)} y1={dTop} color={C_DELIVERED} rounded={!r.failed} />}
                {r.failed > 0 && <Column x={x} w={bw} y0={dTop - gap} y1={fTop} color={C_FAILED} rounded />}
                <text x={cx} y={H - 8} textAnchor="middle">
                  {i % (compact ? 3 : 1) === 0 ? dayLabel(r.date, compact) : ""}
                </text>
                <rect
                  x={pad.l + slot * i}
                  y={pad.t}
                  width={slot}
                  height={ih}
                  fill="transparent"
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover(null)}
                />
              </g>
            );
          })}
        </svg>
        {h && hover !== null && (
          <div
            className="map-card"
            role="status"
            style={{
              position: "absolute",
              top: 0,
              left: `${((pad.l + slot * hover + slot / 2) / W) * 100}%`,
              transform: `translateX(${hover > rows.length / 2 ? "-105%" : "5%"})`,
              pointerEvents: "none",
              fontSize: 12,
              minWidth: 150,
            }}
          >
            <strong style={{ color: "var(--ink)" }}>{dayLabel(h.date, false)}</strong>
            <div className="tabular">
              {h.delivered} delivered · {h.failed} failed
            </div>
            <div className="tabular">On time {pct(h.on_time_pct)}</div>
          </div>
        )}
      </div>
    </div>
  );
}

function Column({
  x,
  w,
  y0,
  y1,
  color,
  rounded,
}: {
  x: number;
  w: number;
  y0: number;
  y1: number;
  color: string;
  rounded: boolean;
}) {
  const h = Math.max(0, y0 - y1);
  const r = rounded ? Math.min(4, h / 2, w / 2) : 0;
  // Rounded data end at the top only; the baseline end stays square.
  const d = `M${x},${y0} V${y1 + r} Q${x},${y1} ${x + r},${y1} H${x + w - r} Q${x + w},${y1} ${x + w},${y1 + r} V${y0} Z`;
  return <path d={d} fill={color} />;
}

function DayTable({ rows }: { rows: DayStats[] }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col" className="num">
              Delivered
            </th>
            <th scope="col" className="num">
              Failed
            </th>
            <th scope="col" className="num">
              Cancelled
            </th>
            <th scope="col" className="num">
              On time
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.date}>
              <td className="tabular">{r.date}</td>
              <td className="num tabular">{r.delivered}</td>
              <td className="num tabular">{r.failed}</td>
              <td className="num tabular">{r.cancelled}</td>
              <td className="num tabular">{pct(r.on_time_pct)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FailureBars({ rows }: { rows: { reason: string; count: number }[] }) {
  const max = Math.max(...rows.map((r) => r.count));
  return (
    <div className="bars">
      {rows.map((r) => (
        <div key={r.reason} className="bar-row">
          <span>{FAILURE_LABEL[r.reason] ?? humanize(r.reason)}</span>
          <span className="bar-track" aria-hidden>
            <span className="bar-fill" style={{ width: `${(r.count / max) * 100}%` }} />
          </span>
          <span className="tabular num">{r.count}</span>
        </div>
      ))}
    </div>
  );
}

const ACTIONS = [
  { v: "", label: "All actions" },
  { v: "order.", label: "Orders" },
  { v: "order.transition", label: "Status changes" },
  { v: "sync.conflict", label: "Offline conflicts" },
  { v: "conflict.", label: "Conflict reviews" },
  { v: "route.", label: "Routes" },
  { v: "shift.", label: "Shifts" },
  { v: "driver.", label: "Driver availability" },
  { v: "proof.", label: "Proofs" },
  { v: "settings.", label: "Settings" },
  { v: "simulator.", label: "Simulator" },
  { v: "auth.", label: "Sign-ins" },
];

function AuditView() {
  const [action, setAction] = useState("");
  const q = useInfiniteQuery({
    queryKey: ["history", action],
    queryFn: ({ pageParam }) =>
      api.get<HistoryPageT>(
        `/api/v1/history${qs({ action: action || undefined, before: pageParam || undefined, limit: 50 })}`,
      ),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
  const items = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  return (
    <div className="stack">
      <div className="row">
        <select
          className="select"
          style={{ width: 220 }}
          aria-label="Filter by action"
          value={action}
          onChange={(e) => setAction(e.target.value)}
        >
          {ACTIONS.map((a) => (
            <option key={a.v} value={a.v}>
              {a.label}
            </option>
          ))}
        </select>
      </div>
      {q.isPending ? (
        <div className="card card-pad">
          <SkeletonRows rows={8} />
        </div>
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        <div className="card">
          <EmptyState title="No entries" />
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Who</th>
                  <th scope="col">Action</th>
                  <th scope="col">What happened</th>
                  <th scope="col">Request</th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => (
                  <tr key={a.id}>
                    <td className="tabular nowrap">{dateTime(a.created_at)}</td>
                    <td className="nowrap">
                      {a.actor_name ?? "System"}
                      {a.actor_role && (
                        <div className="muted" style={{ fontSize: 12 }}>
                          {a.actor_role}
                        </div>
                      )}
                    </td>
                    <td className="mono nowrap" style={{ fontSize: 12 }}>
                      {a.action}
                    </td>
                    <td>
                      {a.entity_type === "order" && a.entity_id ? (
                        <Link to={`/orders/${a.entity_id}`}>{a.summary}</Link>
                      ) : (
                        a.summary
                      )}
                    </td>
                    <td className="mono muted" style={{ fontSize: 12 }} title={a.correlation_id ?? undefined}>
                      {a.correlation_id?.slice(0, 8) ?? "–"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {q.hasNextPage && (
            <div className="pager">
              <button
                type="button"
                className="btn"
                onClick={() => void q.fetchNextPage()}
                disabled={q.isFetchingNextPage}
              >
                {q.isFetchingNextPage ? "Loading…" : "Load older entries"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
