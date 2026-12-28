import { useState } from "react";
import { Link } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitCompareArrows } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { CONFLICT_LABEL, STATUS_LABEL } from "../lib/format";
import { dateTime, time } from "../lib/time";
import type { Conflict } from "../lib/types";
import { Dialog, Field, Spinner, StatusPill } from "./ui";
import { useToast } from "../app/toast";

export function ConflictCard({ c, canWrite, compact }: { c: Conflict; canWrite: boolean; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="banner banner-warn" style={{ alignItems: "flex-start" }}>
      <GitCompareArrows size={16} aria-hidden />
      <div className="grow">
        <div>
          <strong>
            {compact ? (
              <Link to={`/orders/${c.order_id}`} style={{ color: "inherit" }}>
                {c.order_reference}
              </Link>
            ) : (
              c.order_reference
            )}
            : {CONFLICT_LABEL[c.reason] ?? c.reason}
          </strong>
        </div>
        <div style={{ marginTop: 2 }}>
          {c.driver_name} marked it <b>{STATUS_LABEL[c.attempted_status].toLowerCase()}</b> offline at{" "}
          {time(c.occurred_at)}; the server had it as {STATUS_LABEL[c.server_status].toLowerCase()}. Nothing was
          changed.
        </div>
        {c.driver_note && <div style={{ marginTop: 4 }}>Driver note: “{c.driver_note}”</div>}
        {canWrite && !c.resolved_at && (
          <button type="button" className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => setOpen(true)}>
            Review
          </button>
        )}
        {c.resolved_at && (
          <div style={{ marginTop: 4 }}>
            Resolved ({c.resolution?.replace(/_/g, " ")}) {dateTime(c.resolved_at)}
          </div>
        )}
      </div>
      {open && <ResolveDialog c={c} onClose={() => setOpen(false)} />}
    </div>
  );
}

function ResolveDialog({ c, onClose }: { c: Conflict; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState("");
  const m = useMutation({
    mutationFn: (resolution: "dismiss" | "apply_driver_action") =>
      api.post<Conflict>(`/api/v1/conflicts/${c.id}/resolve`, { resolution, note }),
    onSuccess: (_, r) => {
      void qc.invalidateQueries({ queryKey: ["board"] });
      void qc.invalidateQueries({ queryKey: ["order", c.order_id] });
      void qc.invalidateQueries({ queryKey: ["conflicts"] });
      toast.ok(
        r === "dismiss"
          ? "Conflict dismissed; server state kept"
          : `${STATUS_LABEL[c.attempted_status]} applied for ${c.driver_name}`,
      );
      onClose();
    },
    onError: (e) => toast.error("Could not resolve", (e as ApiError).message),
  });
  return (
    <Dialog
      open
      title={`Review conflict on ${c.order_reference}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn" disabled={m.isPending} onClick={() => m.mutate("dismiss")}>
            Keep server state
          </button>
          {c.can_apply && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={m.isPending}
              onClick={() => m.mutate("apply_driver_action")}
            >
              {m.isPending && <Spinner />} Accept driver's {STATUS_LABEL[c.attempted_status].toLowerCase()}
            </button>
          )}
        </>
      }
    >
      <div className="stack">
        <dl className="dl">
          <dt>Driver action</dt>
          <dd>
            <StatusPill status={c.attempted_status} /> at {dateTime(c.occurred_at)} (recorded offline)
          </dd>
          <dt>Server state then</dt>
          <dd>
            <StatusPill status={c.server_status} />
          </dd>
          <dt>Server state now</dt>
          <dd>
            <StatusPill status={c.current_status} />
          </dd>
          <dt>Why</dt>
          <dd>{CONFLICT_LABEL[c.reason] ?? c.reason}</dd>
          {c.driver_note && (
            <>
              <dt>Driver note</dt>
              <dd>{c.driver_note}</dd>
            </>
          )}
        </dl>
        <p className="subtle" style={{ fontSize: 13 }}>
          {c.can_apply
            ? `Accepting hands the order back to ${c.driver_name} and records the outcome at the time the driver gave. Both choices are audited.`
            : "The driver's action can no longer be applied to this order, so the only option is to keep the server state."}
        </p>
        <Field label="Note for the audit log (optional)">
          {(id) => (
            <textarea
              id={id}
              className="textarea"
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}
