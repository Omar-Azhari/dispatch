import { time } from "../lib/time";
import type { Driver } from "../lib/types";

export function DriverStatus({ d }: { d: Driver }) {
  if (d.availability === "off_duty") return <span className="pill tone-neutral">Off duty</span>;
  if (d.availability === "on_break") return <span className="pill tone-warn">On break</span>;
  if (d.shift?.status === "active") return <span className="pill tone-ok">On shift</span>;
  if (d.shift?.status === "scheduled") return <span className="pill tone-info">Starts {time(d.shift.starts_at)}</span>;
  return <span className="pill tone-neutral">No shift</span>;
}
