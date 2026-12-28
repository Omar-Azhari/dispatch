import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ExternalLink,
  List,
  Map as MapIcon,
  Play,
  Route as RouteIcon,
  Search,
  Square,
  X,
} from "lucide-react";
import { useAtRiskCount, BoardKpis } from "./board/Kpis";
import { atRisk, freshnessOf, useBoard, useNow } from "../app/hooks";
import { useCanWrite, useMe } from "../app/session";
import { useToast } from "../app/toast";
import { MapView, type MapDriver, type MapOrder } from "../components/MapView";
import {
  Avatar,
  EmptyState,
  ErrorState,
  FreshnessTag,
  PriorityTag,
  SkeletonRows,
  Spinner,
  StatusPill,
} from "../components/ui";
import { ConflictCard } from "../components/ConflictCard";
import { AssignPanel } from "../components/AssignPanel";
import { DriverStatus } from "../components/DriverStatus";
import { api, ApiError } from "../lib/api";
import { ACTIVE, STATUS_LABEL, STATUS_MAP_COLOR, TERMINAL, humanize } from "../lib/format";
import { age, time, windowLabel } from "../lib/time";
import type { Board, Driver, Order, SimStatus } from "../lib/types";

type Tab = "dispatch" | "active" | "drivers" | "conflicts" | "done";

export function LiveBoardPage() {
  const board = useBoard();
  const [params, setParams] = useSearchParams();
  const tab = (params.get("tab") as Tab) || "dispatch";
  const selOrder = params.get("order");
  const selDriver = params.get("driver");
  const [q, setQ] = useState("");
  const [view, setView] = useState<"list" | "map">("list");
  const now = useNow(5000);
  const me = useMe();

  const setParam = (k: string, v: string | null) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (v === null) n.delete(k);
        else n.set(k, v);
        if (k === "order" && v) n.delete("driver");
        if (k === "driver" && v) n.delete("order");
        return n;
      },
      { replace: true },
    );

  const b = board.data;
  const settings = b?.workspace.settings ?? me.workspace.settings;
  const lists = useMemo(() => {
    const orders = b?.orders ?? [];
    const match = (o: Order) => {
      if (!q) return true;
      const s = q.toLowerCase();
      return (
        o.reference.toLowerCase().includes(s) ||
        o.dropoff.label.toLowerCase().includes(s) ||
        (o.assigned_driver?.display_name.toLowerCase().includes(s) ?? false)
      );
    };
    const byWindow = (a: Order, c: Order) => +new Date(a.window.end) - +new Date(c.window.end);
    return {
      dispatch: orders.filter((o) => o.status === "pending" && match(o)).sort(byWindow),
      active: orders.filter((o) => ACTIVE.includes(o.status) && match(o)).sort(byWindow),
      done: orders
        .filter((o) => TERMINAL.includes(o.status) && match(o))
        .sort((a, c) => +new Date(c.updated_at) - +new Date(a.updated_at)),
    };
  }, [b, q]);
  const riskCount = useAtRiskCount(b, now);

  if (board.isPending) {
    return (
      <div className="board" data-view={view}>
        <BoardKpis board={undefined} now={now} riskCount={0} />
        <div className="board-list">
          <SkeletonRows rows={8} />
        </div>
        <div className="board-map">
          <div className="map" />
        </div>
      </div>
    );
  }
  if (board.isError || !b) return <ErrorState error={board.error} onRetry={() => void board.refetch()} />;

  const selectedOrder = selOrder ? (b.orders.find((o) => o.id === selOrder) ?? null) : null;
  const selectedDriver = selDriver ? (b.drivers.find((d) => d.id === selDriver) ?? null) : null;

  const mapOrders: MapOrder[] = b.orders
    .filter((o) => o.status !== "cancelled")
    .map((o) => ({
      id: o.id,
      ref: o.reference,
      lat: o.dropoff.lat,
      lng: o.dropoff.lng,
      status: o.status,
      faded: TERMINAL.includes(o.status),
    }));
  const mapDrivers: MapDriver[] = b.drivers
    .filter((d) => d.position)
    .map((d) => {
      const f = freshnessOf(d.position!.recorded_at, settings, now);
      return {
        id: d.id,
        name: d.display_name,
        lat: d.position!.lat,
        lng: d.position!.lng,
        freshness: f,
        tag: f === "stale" ? "stale" : undefined,
      };
    });

  const tabs: { id: Tab; label: string; n: number }[] = [
    { id: "dispatch", label: "Pending", n: lists.dispatch.length },
    { id: "active", label: "Active", n: lists.active.length },
    { id: "drivers", label: "Drivers", n: b.drivers.length },
    { id: "conflicts", label: "Conflicts", n: b.conflicts.length },
    { id: "done", label: "Done", n: lists.done.length },
  ];

  return (
    <div className="board" data-view={view}>
      <BoardKpis board={b} now={now} riskCount={riskCount} />
      <div className="board-switch">
        <div className="seg" role="group" aria-label="Board view">
          <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>
            <List size={14} aria-hidden /> List
          </button>
          <button type="button" aria-pressed={view === "map"} onClick={() => setView("map")}>
            <MapIcon size={14} aria-hidden /> Map
          </button>
        </div>
      </div>
      <section className="board-list" aria-label="Deliveries and drivers">
        <div className="tabs" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              role="tab"
              type="button"
              aria-selected={tab === t.id}
              onClick={() => setParam("tab", t.id)}
            >
              {t.label} <span className="n">{t.n}</span>
            </button>
          ))}
        </div>
        {tab !== "drivers" && tab !== "conflicts" && (
          <div className="list-tools">
            <div className="search-wrap" style={{ flex: 1 }}>
              <Search size={14} aria-hidden />
              <input
                className="input input-search"
                placeholder="Reference, address or driver"
                aria-label="Filter the list"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
          </div>
        )}
        <div className="scroll" role="tabpanel">
          {tab === "dispatch" && (
            <OrderList
              orders={lists.dispatch}
              now={now}
              selected={selOrder}
              onSelect={(id) => setParam("order", id)}
              empty={{ title: "Nothing waiting", body: "Every delivery has a driver. New orders appear here." }}
            />
          )}
          {tab === "active" && (
            <OrderList
              orders={lists.active}
              now={now}
              selected={selOrder}
              onSelect={(id) => setParam("order", id)}
              empty={{ title: "No deliveries in progress", body: "Assigned and en-route deliveries appear here." }}
            />
          )}
          {tab === "done" && (
            <OrderList
              orders={lists.done}
              now={now}
              selected={selOrder}
              onSelect={(id) => setParam("order", id)}
              empty={{ title: "Nothing completed yet today" }}
            />
          )}
          {tab === "drivers" && (
            <DriverList board={b} now={now} selected={selDriver} onSelect={(id) => setParam("driver", id)} />
          )}
          {tab === "conflicts" && (
            <div style={{ padding: 12, display: "grid", gap: 8 }}>
              {b.conflicts.length === 0 ? (
                <EmptyState
                  title="No conflicts"
                  body="When a driver's offline action no longer matches the server (for example after a reassignment), it lands here for review instead of overwriting anything."
                />
              ) : (
                b.conflicts.map((c) => (
                  <ConflictCard key={c.id} c={c} canWrite={me.principal.role === "dispatcher"} compact />
                ))
              )}
            </div>
          )}
        </div>
      </section>
      <section className={`board-map ${selectedOrder || selectedDriver ? "has-drawer" : ""}`} aria-label="Map">
        <MapView
          basemap={settings.basemap}
          zones={b.zones}
          orders={mapOrders}
          drivers={mapDrivers}
          selectedOrderId={selOrder}
          selectedDriverId={selDriver}
          onSelectOrder={(id) => setParam("order", id)}
          onSelectDriver={(id) => setParam("driver", id)}
          fitKey="board"
          label="Map of deliveries and driver positions. The same information is in the list."
        />
        <div className="map-overlay">
          <div className="map-card legend" aria-label="Map legend">
            {(["pending", "assigned", "en_route", "arrived", "delivered", "failed"] as const).map((s) => (
              <span key={s}>
                <i
                  style={
                    s === "pending"
                      ? { background: "#fff", border: "2px solid #4f565d", boxShadow: "none" }
                      : { background: STATUS_MAP_COLOR[s] }
                  }
                />
                {STATUS_LABEL[s]}
              </span>
            ))}
            <span>
              <i style={{ background: "#1d2329" }} /> Driver
            </span>
            <span>
              <i style={{ background: "#fff", border: "1.5px dashed #5f676f", boxShadow: "none" }} /> Stale position
            </span>
          </div>
          {me.demo_mode && <SimControl sim={b.simulator} />}
        </div>
        {selectedOrder && <OrderDrawer order={selectedOrder} now={now} onClose={() => setParam("order", null)} />}
        {selectedDriver && (
          <DriverDrawer
            driver={selectedDriver}
            board={b}
            now={now}
            onClose={() => setParam("driver", null)}
            onSelectOrder={(id) => setParam("order", id)}
          />
        )}
      </section>
    </div>
  );
}

function OrderList(props: {
  orders: Order[];
  now: number;
  selected: string | null;
  onSelect: (id: string) => void;
  empty: { title: string; body?: string };
}) {
  if (props.orders.length === 0) return <EmptyState title={props.empty.title} body={props.empty.body} />;
  return (
    <div>
      {props.orders.map((o) => {
        const risk = atRisk(o, props.now);
        return (
          <button
            key={o.id}
            type="button"
            className="item"
            aria-current={props.selected === o.id}
            onClick={() => props.onSelect(o.id)}
          >
            <div className="grow">
              <div className="line1">
                <span className="ref">{o.reference}</span>
                <StatusPill status={o.status} />
                {o.priority !== "standard" && <PriorityTag priority={o.priority} />}
              </div>
              <div className="addr">{o.dropoff.label}</div>
              <div className="meta">
                <span className={risk ? "risk" : undefined}>
                  {risk && <AlertTriangle size={11} aria-hidden style={{ verticalAlign: -1, marginRight: 3 }} />}
                  {windowLabel(o.window)}
                  {risk && <span className="sr-only"> (window at risk)</span>}
                </span>
                {o.zone && <span>{o.zone.code}</span>}
                {o.assigned_driver && <span>{o.assigned_driver.display_name}</span>}
                {o.delivered_at && <span>Delivered {time(o.delivered_at)}</span>}
                {o.status === "failed" && o.failure_reason && <span>{humanize(o.failure_reason)}</span>}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

function DriverList({
  board,
  now,
  selected,
  onSelect,
}: {
  board: Board;
  now: number;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const s = board.workspace.settings;
  return (
    <div>
      {board.drivers.map((d) => {
        const f = d.position ? freshnessOf(d.position.recorded_at, s, now) : null;
        return (
          <button
            key={d.id}
            type="button"
            className="item"
            aria-current={selected === d.id}
            onClick={() => onSelect(d.id)}
          >
            <Avatar name={d.display_name} stale={f === "stale" || !d.position} />
            <div className="grow">
              <div className="line1">
                <strong style={{ fontWeight: 500 }}>{d.display_name}</strong>
                <DriverStatus d={d} />
              </div>
              <div className="meta">
                <span>{d.vehicle?.label ?? "No vehicle"}</span>
                <span>
                  {d.workload.active} active · {d.workload.delivered_today} delivered
                </span>
                {d.position && f && (
                  <span>
                    {f === "stale"
                      ? `Stale, last seen ${age(d.position.recorded_at, now)}`
                      : `Seen ${age(d.position.recorded_at, now)}`}
                  </span>
                )}
                {!d.position && d.shift?.status === "active" && <span>No position yet</span>}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

function OrderDrawer({ order, now, onClose }: { order: Order; now: number; onClose: () => void }) {
  const canWrite = useCanWrite();
  const canAssign = canWrite && ["pending", "assigned", "en_route"].includes(order.status);
  return (
    <aside className="board-drawer" aria-label={`Order ${order.reference}`}>
      <div className="drawer-head">
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="row">
            <h3 className="mono">{order.reference}</h3>
            <StatusPill status={order.status} />
          </div>
          <div className="subtle" style={{ fontSize: 13, marginTop: 4 }}>
            {order.dropoff.label}
          </div>
        </div>
        <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="Close details">
          <X size={16} aria-hidden />
        </button>
      </div>
      <div className="drawer-body stack">
        <dl className="dl">
          <dt>Window</dt>
          <dd className={atRisk(order, now) ? "risk" : undefined}>
            {windowLabel(order.window)}
            {atRisk(order, now) && " · at risk"}
          </dd>
          <dt>Priority</dt>
          <dd>
            <PriorityTag priority={order.priority} />
          </dd>
          <dt>Driver</dt>
          <dd>{order.assigned_driver?.display_name ?? <span className="muted">Unassigned</span>}</dd>
          <dt>Zone</dt>
          <dd>{order.zone ? `${order.zone.code} · ${order.zone.name}` : "–"}</dd>
          {order.notes && (
            <>
              <dt>Notes</dt>
              <dd>{order.notes}</dd>
            </>
          )}
        </dl>
        {canAssign && (
          <div>
            <div className="section-title" style={{ marginBottom: 4 }}>
              {order.assigned_driver ? "Reassign" : "Assign"} to the nearest available driver
            </div>
            <AssignPanel order={order} />
          </div>
        )}
      </div>
      <div className="drawer-foot">
        <Link className="btn" to={`/orders/${order.id}`}>
          <ExternalLink size={14} aria-hidden /> Full details and timeline
        </Link>
      </div>
    </aside>
  );
}

function DriverDrawer({
  driver,
  board,
  now,
  onClose,
  onSelectOrder,
}: {
  driver: Driver;
  board: Board;
  now: number;
  onClose: () => void;
  onSelectOrder: (id: string) => void;
}) {
  const f = driver.position ? freshnessOf(driver.position.recorded_at, board.workspace.settings, now) : null;
  const orders = board.orders.filter((o) => o.assigned_driver?.id === driver.id && ACTIVE.includes(o.status));
  return (
    <aside className="board-drawer" aria-label={driver.display_name}>
      <div className="drawer-head">
        <Avatar name={driver.display_name} size="lg" stale={f === "stale"} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h3>{driver.display_name}</h3>
          <div className="row" style={{ marginTop: 4 }}>
            <DriverStatus d={driver} />
            {driver.app_online ? (
              <span className="pill tone-ok">App connected</span>
            ) : (
              <span className="pill tone-neutral">App not connected</span>
            )}
          </div>
        </div>
        <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="Close details">
          <X size={16} aria-hidden />
        </button>
      </div>
      <div className="drawer-body stack">
        <dl className="dl">
          <dt>Position</dt>
          <dd>
            {driver.position && f ? (
              <>
                <FreshnessTag freshness={f} age={age(driver.position.recorded_at, now)} />{" "}
                <span className="muted">({humanize(driver.position.source)})</span>
              </>
            ) : (
              <span className="muted">No position shared</span>
            )}
          </dd>
          <dt>Shift</dt>
          <dd>
            {driver.shift
              ? `${time(driver.shift.starts_at)}–${time(driver.shift.ends_at)} from ${driver.shift.start_label}`
              : "None today"}
          </dd>
          <dt>Location mode</dt>
          <dd>{driver.shift?.location_mode ? humanize(driver.shift.location_mode) : "–"}</dd>
          <dt>Vehicle</dt>
          <dd>{driver.vehicle ? `${driver.vehicle.label} (${driver.vehicle.kind})` : "–"}</dd>
          <dt>Today</dt>
          <dd className="tabular">
            {driver.workload.delivered_today} delivered · {driver.workload.failed_today} failed
          </dd>
        </dl>
        {f === "stale" && (
          <div className="banner banner-warn">
            <AlertTriangle size={16} aria-hidden />
            <div className="grow">
              The last position is {age(driver.position!.recorded_at, now)}. The driver may be in a dead zone or the app
              may be closed. The marker shows where they were, not where they are.
            </div>
          </div>
        )}
        <div>
          <div className="section-title">Active deliveries ({orders.length})</div>
          {orders.length === 0 ? (
            <p className="muted" style={{ fontSize: 13 }}>
              None assigned.
            </p>
          ) : (
            <div className="card">
              {orders.map((o) => (
                <button key={o.id} type="button" className="item" onClick={() => onSelectOrder(o.id)}>
                  <div className="grow">
                    <div className="line1">
                      <span className="ref">{o.reference}</span>
                      <StatusPill status={o.status} />
                    </div>
                    <div className="meta">
                      <span className={atRisk(o, now) ? "risk" : undefined}>{windowLabel(o.window)}</span>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="drawer-foot">
        <Link className="btn" to={`/routes?driver=${driver.id}`}>
          <RouteIcon size={14} aria-hidden /> Plan route
        </Link>
        <Link className="btn btn-ghost" to={`/drivers/${driver.id}`}>
          Driver details
        </Link>
      </div>
    </aside>
  );
}

function SimControl({ sim: initial }: { sim: SimStatus }) {
  const canWrite = useCanWrite();
  const qc = useQueryClient();
  const toast = useToast();
  const [chaos, setChaos] = useState(true);
  // Open by default only where the card does not cover the map.
  const [wide] = useState(() => window.matchMedia("(min-width: 1281px)").matches);
  const [speed, setSpeed] = useState(6);
  const sim = useQuery({
    queryKey: ["sim"],
    queryFn: () => api.get<SimStatus>("/api/v1/simulator"),
    initialData: initial,
    refetchInterval: (q) => (q.state.data?.running ? 2000 : false),
  });
  const s = sim.data;
  const start = useMutation({
    mutationFn: () =>
      api.post<SimStatus>("/api/v1/simulator/start", {
        speed_multiplier: speed,
        interval_ms: 2000,
        chaos,
        duration_min: 20,
      }),
    onSuccess: (d) => {
      qc.setQueryData(["sim"], d);
      void qc.invalidateQueries({ queryKey: ["board"] });
    },
    onError: (e) => toast.error("Simulator did not start", (e as ApiError).message),
  });
  const stop = useMutation({
    mutationFn: () => api.post<SimStatus>("/api/v1/simulator/stop"),
    onSuccess: (d) => {
      qc.setQueryData(["sim"], d);
      void qc.invalidateQueries({ queryKey: ["board"] });
    },
  });
  return (
    <details className="map-card sim-card" style={{ fontSize: 12 }} open={wide}>
      <summary className="row between">
        <strong style={{ color: "var(--ink)" }}>Location simulator</strong>
        {s.running ? (
          <span className="pill tone-info">Running</span>
        ) : (
          <span className="pill tone-neutral">Stopped</span>
        )}
      </summary>
      <div style={{ marginTop: 4 }}>
        {s.running
          ? `${s.accepted} fixes accepted · ${s.duplicates_sent} duplicates and ${s.out_of_order_sent} out-of-order sent on purpose · ${s.ignored_by_projection} ignored by the projection`
          : "Moves on-shift drivers toward their next stop. Positions are simulated, not real."}
      </div>
      {canWrite && (
        <div className="row row-wrap" style={{ marginTop: 8 }}>
          {s.running ? (
            <button type="button" className="btn btn-sm" onClick={() => stop.mutate()} disabled={stop.isPending}>
              <Square size={12} aria-hidden /> Stop
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => start.mutate()}
                disabled={start.isPending}
              >
                {start.isPending ? <Spinner size={12} /> : <Play size={12} aria-hidden />} Start
              </button>
              <label className="row" style={{ gap: 4 }}>
                <span>Speed</span>
                <select
                  className="select"
                  style={{ height: 30, width: 64 }}
                  value={speed}
                  onChange={(e) => setSpeed(Number(e.target.value))}
                >
                  {[1, 3, 6, 10, 20].map((n) => (
                    <option key={n} value={n}>
                      ×{n}
                    </option>
                  ))}
                </select>
              </label>
              <label className="check" style={{ alignItems: "center", fontSize: 12 }}>
                <input type="checkbox" checked={chaos} onChange={(e) => setChaos(e.target.checked)} />
                Send duplicates and late fixes
              </label>
            </>
          )}
        </div>
      )}
    </details>
  );
}
