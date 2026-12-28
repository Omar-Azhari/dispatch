import { useMemo } from "react";
import { atRisk } from "../../app/hooks";
import { isoDay } from "../../lib/time";
import type { Board } from "../../lib/types";

export function useAtRiskCount(b: Board | undefined, now: number) {
  return useMemo(() => (b ? b.orders.filter((o) => atRisk(o, now)).length : 0), [b, now]);
}

export function BoardKpis({ board, riskCount }: { board: Board | undefined; now: number; riskCount: number }) {
  const today = isoDay();
  const o = board?.orders ?? [];
  const count = (f: (x: (typeof o)[number]) => boolean) => o.filter(f).length;
  const delivered = count((x) => x.status === "delivered" && !!x.delivered_at && isoDay(x.delivered_at) === today);
  const failed = count((x) => x.status === "failed" && !!x.failed_at && isoDay(x.failed_at) === today);
  const onShift = (board?.drivers ?? []).filter((d) => d.shift?.status === "active").length;
  const items: { label: string; value: number | string; sub?: string; alert?: boolean; title?: string }[] = [
    { label: "To dispatch", value: count((x) => x.status === "pending") },
    { label: "In progress", value: count((x) => ["assigned", "en_route", "arrived"].includes(x.status)) },
    {
      label: "Window at risk",
      value: riskCount,
      alert: riskCount > 0,
      title: "Pending, assigned or en route, and the window ends within 30 minutes or has ended",
    },
    { label: "Delivered today", value: delivered, sub: failed ? `${failed} failed` : undefined },
    { label: "Drivers on shift", value: onShift, sub: board ? `of ${board.drivers.length}` : undefined },
    { label: "Open conflicts", value: board?.conflicts.length ?? 0, alert: (board?.conflicts.length ?? 0) > 0 },
  ];
  return (
    <div className="kpis" role="group" aria-label="Today at a glance">
      {items.map((k) => (
        <div key={k.label} className={`kpi ${k.alert ? "kpi-alert" : ""}`} title={k.title}>
          <div className="label">{k.label}</div>
          <div className="value">
            {board ? k.value : "–"}
            {k.sub && <small>{k.sub}</small>}
          </div>
        </div>
      ))}
    </div>
  );
}
