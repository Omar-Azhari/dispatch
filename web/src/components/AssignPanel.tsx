import { useState } from "react";
import { useAssign, useCandidates } from "../app/hooks";
import { distanceShort } from "../lib/format";
import { age } from "../lib/time";
import type { Order } from "../lib/types";
import { Avatar, ErrorState, SkeletonRows, Spinner } from "./ui";

export function basisLabel(b: string, at: string | null) {
  switch (b) {
    case "live_position":
      return `from position ${at ? age(at) : ""}`.trim();
    case "shift_start":
      return "from shift start (no recent position)";
    case "shift_start_position_stale":
      return `from shift start; last position ${at ? age(at) : "stale"}`;
    default:
      return "distance unknown";
  }
}

/** Candidates ranked by the server: eligibility, then straight-line distance, then workload. */
export function AssignPanel({ order, onDone }: { order: Order; onDone?: () => void }) {
  const cands = useCandidates(order.id);
  const assign = useAssign();
  const [reason, setReason] = useState("");
  const needsReason = order.status === "en_route";
  return (
    <div>
      <p className="hint" style={{ marginBottom: 10 }}>
        Ranked by eligibility (shift, availability, window), then straight-line distance, then current workload.
        Distances are estimates, not road distances.
      </p>
      {needsReason && (
        <div className="field" style={{ marginBottom: 10 }}>
          <label htmlFor={`reason-${order.id}`}>Reason for reassigning (required while the driver is en route)</label>
          <input
            id={`reason-${order.id}`}
            className="input"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={200}
          />
        </div>
      )}
      {cands.isPending && <SkeletonRows rows={3} />}
      {cands.isError && <ErrorState error={cands.error} onRetry={() => void cands.refetch()} />}
      {cands.data && cands.data.candidates.length === 0 && <p className="muted">No drivers in this workspace</p>}
      {cands.data?.candidates.map((c) => {
        const current = order.assigned_driver?.id === c.driver_id;
        const top = c.rank === 1 && c.eligibility.eligible && !current;
        return (
          <div key={c.driver_id} className={`cand ${c.eligibility.eligible ? "" : "is-ineligible"}`}>
            <Avatar name={c.display_name} />
            <div className="grow">
              <div className="name">
                {c.display_name} {current && <span className="muted">(current)</span>}
                {top && <span className="sr-only"> (nearest eligible)</span>}
              </div>
              <div className="why">
                {c.eligibility.eligible
                  ? `${c.active_orders} active · ${basisLabel(c.distance_basis, c.basis_at)}`
                  : c.eligibility.reason}
              </div>
            </div>
            <div className="dist">{distanceShort(c.distance_m)}</div>
            <button
              type="button"
              className={`btn btn-sm ${top ? "btn-primary" : ""}`}
              disabled={!c.eligibility.eligible || current || assign.isPending || (needsReason && !reason.trim())}
              onClick={() =>
                assign.mutate(
                  { order, driverId: c.driver_id, driverName: c.display_name, reason },
                  { onSuccess: () => onDone?.() },
                )
              }
              aria-label={`Assign ${order.reference} to ${c.display_name}`}
            >
              {assign.isPending && assign.variables?.driverId === c.driver_id ? <Spinner /> : "Assign"}
            </button>
          </div>
        );
      })}
    </div>
  );
}
