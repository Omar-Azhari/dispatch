import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus, Search, X } from "lucide-react";
import { api, qs } from "../lib/api";
import { STATUS_LABEL, STATUS_ORDER } from "../lib/format";
import { dateTime, isoDay, windowLabel } from "../lib/time";
import type { Driver, OrderPage, OrderStatus } from "../lib/types";
import { useCanWrite, useMe } from "../app/session";
import { atRisk, useNow } from "../app/hooks";
import { EmptyState, ErrorState, PriorityTag, SkeletonRows, StatusPill } from "../components/ui";
import { OrderFormDialog } from "../components/OrderForm";

const STORE_KEY = "dispatch.orders.filters";
const FILTER_KEYS = ["status", "priority", "driver_id", "unassigned", "q", "day", "sort", "dir", "page"] as const;

/** Filters live in the URL (shareable, back button works) and are remembered between visits. */
function useOrderFilters() {
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (FILTER_KEYS.some((k) => params.has(k))) return;
    try {
      const saved = localStorage.getItem(STORE_KEY);
      if (saved) setParams(new URLSearchParams(saved), { replace: true });
    } catch {
      /* storage may be unavailable */
    }
    // Only on first mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const keep = new URLSearchParams();
    for (const k of FILTER_KEYS) if (k !== "page" && params.get(k)) keep.set(k, params.get(k)!);
    try {
      localStorage.setItem(STORE_KEY, keep.toString());
    } catch {
      /* ignore */
    }
  }, [params]);
  const get = (k: (typeof FILTER_KEYS)[number]) => params.get(k) ?? "";
  const update = (patch: Partial<Record<(typeof FILTER_KEYS)[number], string | null>>) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === "") n.delete(k);
          else n.set(k, v);
        }
        if (!("page" in patch)) n.delete("page");
        return n;
      },
      { replace: true },
    );
  return { get, update, clear: () => setParams(new URLSearchParams(), { replace: true }) };
}

export function OrdersPage() {
  const f = useOrderFilters();
  const me = useMe();
  const canWrite = useCanWrite();
  const navigate = useNavigate();
  const now = useNow(30_000);
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState(f.get("q"));
  useEffect(() => setQ(f.get("q")), [f.get("q")]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const t = setTimeout(() => {
      if (q !== f.get("q")) f.update({ q });
    }, 300);
    return () => clearTimeout(t);
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps

  const statuses = f.get("status") ? (f.get("status").split(",") as OrderStatus[]) : [];
  const sort = f.get("sort") || "window_start";
  const dir = f.get("dir") || "desc";
  const page = Number(f.get("page") || 1);
  const query = {
    status: f.get("status") || undefined,
    priority: f.get("priority") || undefined,
    driver_id: f.get("driver_id") || undefined,
    unassigned: f.get("unassigned") === "true" ? "true" : undefined,
    q: f.get("q") || undefined,
    day: f.get("day") || undefined,
    sort,
    dir,
    page,
    page_size: 25,
  };
  const orders = useQuery({
    queryKey: ["orders", query],
    queryFn: () => api.get<OrderPage>(`/api/v1/orders${qs(query)}`),
    placeholderData: keepPreviousData,
  });
  const drivers = useQuery({ queryKey: ["drivers"], queryFn: () => api.get<{ items: Driver[] }>("/api/v1/drivers") });

  const toggleStatus = (s: OrderStatus) => {
    const next = statuses.includes(s) ? statuses.filter((x) => x !== s) : [...statuses, s];
    f.update({ status: next.join(",") || null });
  };
  const sortBy = (key: string) => f.update({ sort: key, dir: sort === key && dir === "desc" ? "asc" : "desc" });
  const active = FILTER_KEYS.some((k) => !["sort", "dir", "page"].includes(k) && f.get(k));
  const pages = orders.data ? Math.max(1, Math.ceil(orders.data.total / orders.data.page_size)) : 1;

  const header = useMemo(
    () => [
      { key: "reference", label: "Reference", cls: undefined as string | undefined },
      { key: "status", label: "Status" },
      { key: "priority", label: "Priority", cls: "hide-mobile" },
      { key: null, label: "Drop-off" },
      { key: "window_start", label: "Window" },
      { key: null, label: "Driver", cls: "hide-mobile" },
      { key: "updated_at", label: "Updated", cls: "hide-mobile" },
    ],
    [],
  );

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2>Orders</h2>
          <div className="subtle" style={{ fontSize: 13, marginTop: 4 }}>
            Every delivery in {me.workspace.name}. Filters are kept in the address bar and remembered on this device.
          </div>
        </div>
        <div className="actions">
          {canWrite && (
            <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
              <Plus size={16} aria-hidden /> New delivery
            </button>
          )}
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-pad stack-sm">
          <div className="row row-wrap" style={{ gap: 8 }}>
            <div className="search-wrap" style={{ flex: "1 1 260px", maxWidth: 360 }}>
              <Search size={14} aria-hidden />
              <input
                className="input input-search"
                type="search"
                aria-label="Search orders"
                placeholder="Reference or drop-off"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
            <select
              className="select"
              style={{ width: 160 }}
              aria-label="Priority"
              value={f.get("priority")}
              onChange={(e) => f.update({ priority: e.target.value || null })}
            >
              <option value="">Any priority</option>
              <option value="urgent">Urgent</option>
              <option value="priority">Priority</option>
              <option value="standard">Standard</option>
            </select>
            <select
              className="select"
              style={{ width: 180 }}
              aria-label="Driver"
              value={f.get("unassigned") === "true" ? "__none" : f.get("driver_id")}
              onChange={(e) =>
                e.target.value === "__none"
                  ? f.update({ unassigned: "true", driver_id: null })
                  : f.update({ driver_id: e.target.value || null, unassigned: null })
              }
            >
              <option value="">Any driver</option>
              <option value="__none">Unassigned</option>
              {drivers.data?.items.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.display_name}
                </option>
              ))}
            </select>
            <input
              type="date"
              className="input"
              style={{ width: 160 }}
              aria-label="Window day"
              value={f.get("day")}
              onChange={(e) => f.update({ day: e.target.value || null })}
            />
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => f.update({ day: isoDay() })}>
              Today
            </button>
            {active && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => (f.clear(), setQ(""))}>
                <X size={14} aria-hidden /> Clear filters
              </button>
            )}
          </div>
          <div className="row row-wrap" role="group" aria-label="Status" style={{ gap: 6 }}>
            {STATUS_ORDER.map((s) => (
              <button
                key={s}
                type="button"
                className="chip"
                aria-pressed={statuses.includes(s)}
                onClick={() => toggleStatus(s)}
              >
                {STATUS_LABEL[s]}
              </button>
            ))}
          </div>
        </div>
      </div>

      {orders.isPending ? (
        <div className="card card-pad">
          <SkeletonRows rows={8} />
        </div>
      ) : orders.isError ? (
        <ErrorState error={orders.error} onRetry={() => void orders.refetch()} />
      ) : orders.data.items.length === 0 ? (
        <div className="card">
          <EmptyState
            title={active ? "No deliveries match these filters" : "No deliveries yet"}
            body={active ? "Try removing a filter." : canWrite ? "Create one to get started." : undefined}
            action={
              active ? (
                <button type="button" className="btn" onClick={() => (f.clear(), setQ(""))}>
                  Clear filters
                </button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <>
          <div className="table-wrap" aria-busy={orders.isFetching}>
            <table className="table">
              <caption className="sr-only">
                Deliveries, sorted by {sort.replace("_", " ")} {dir === "asc" ? "ascending" : "descending"}
              </caption>
              <thead>
                <tr>
                  {header.map((h) => (
                    <th
                      key={h.label}
                      className={h.cls}
                      scope="col"
                      aria-sort={h.key && sort === h.key ? (dir === "asc" ? "ascending" : "descending") : undefined}
                    >
                      {h.key ? (
                        <button type="button" className="th-sort" onClick={() => sortBy(h.key!)}>
                          {h.label}
                          {sort === h.key &&
                            (dir === "asc" ? <ArrowUp size={12} aria-hidden /> : <ArrowDown size={12} aria-hidden />)}
                        </button>
                      ) : (
                        h.label
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {orders.data.items.map((o) => (
                  <tr
                    key={o.id}
                    className="clickable"
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest("a,button")) return;
                      navigate(`/orders/${o.id}`);
                    }}
                  >
                    <td>
                      <a
                        className="mono"
                        href={`/orders/${o.id}`}
                        onClick={(e) => (e.preventDefault(), navigate(`/orders/${o.id}`))}
                      >
                        {o.reference}
                      </a>
                    </td>
                    <td>
                      <StatusPill status={o.status} />
                    </td>
                    <td className="hide-mobile">
                      <PriorityTag priority={o.priority} />
                    </td>
                    <td className="truncate" style={{ maxWidth: 280 }}>
                      {o.dropoff.label}
                    </td>
                    <td className={`tabular nowrap ${atRisk(o, now) ? "risk" : ""}`}>{windowLabel(o.window)}</td>
                    <td className="hide-mobile">
                      {o.assigned_driver?.display_name ?? <span className="muted">Unassigned</span>}
                    </td>
                    <td className="tabular nowrap muted hide-mobile">{dateTime(o.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="pager">
            <span className="tabular">
              {(page - 1) * orders.data.page_size + 1}–{Math.min(page * orders.data.page_size, orders.data.total)} of{" "}
              {orders.data.total}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={page <= 1}
              onClick={() => f.update({ page: String(page - 1) })}
            >
              Previous
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={page >= pages}
              onClick={() => f.update({ page: String(page + 1) })}
            >
              Next
            </button>
          </div>
        </>
      )}
      {creating && (
        <OrderFormDialog
          settings={me.workspace.settings}
          onClose={() => setCreating(false)}
          onSaved={(o) => navigate(`/orders/${o.id}`)}
        />
      )}
    </div>
  );
}
