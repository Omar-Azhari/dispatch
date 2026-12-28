import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import { humanize } from "../lib/format";
import { age, time } from "../lib/time";
import type { Driver } from "../lib/types";
import { useCanWrite, useMe } from "../app/session";
import { useToast } from "../app/toast";
import { freshnessOf, useNow } from "../app/hooks";
import { Avatar, EmptyState, ErrorState, FreshnessTag, SkeletonRows } from "../components/ui";
import { DriverStatus } from "../components/DriverStatus";

export function useSetAvailability() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (v: { id: string; availability: Driver["availability"] }) =>
      api.patch<Driver>(`/api/v1/drivers/${v.id}`, { availability: v.availability }),
    onSuccess: (d) => {
      void qc.invalidateQueries({ queryKey: ["drivers"] });
      void qc.invalidateQueries({ queryKey: ["driver", d.id] });
      void qc.invalidateQueries({ queryKey: ["board"] });
      toast.ok(`${d.display_name} is now ${humanize(d.availability).toLowerCase()}`);
    },
    onError: (e) => toast.error("Could not change availability", (e as ApiError).message),
  });
}

export function AvailabilitySelect({ d, disabled }: { d: Driver; disabled?: boolean }) {
  const m = useSetAvailability();
  return (
    <select
      className="select"
      style={{ width: 140, height: 32 }}
      aria-label={`Availability for ${d.display_name}`}
      value={d.availability}
      disabled={disabled || m.isPending}
      onChange={(e) => m.mutate({ id: d.id, availability: e.target.value as Driver["availability"] })}
    >
      <option value="available">Available</option>
      <option value="on_break">On break</option>
      <option value="off_duty">Off duty</option>
    </select>
  );
}

export function DriversPage() {
  const me = useMe();
  const canWrite = useCanWrite();
  const now = useNow(10_000);
  const q = useQuery({
    queryKey: ["drivers"],
    queryFn: () => api.get<{ items: Driver[] }>("/api/v1/drivers"),
    refetchInterval: 30_000,
  });
  const s = me.workspace.settings;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2>Drivers</h2>
          <div className="subtle" style={{ fontSize: 13, marginTop: 4 }}>
            Shifts, availability and the last position each driver shared. Positions in the demo are simulated.
          </div>
        </div>
      </div>
      {q.isPending ? (
        <div className="card card-pad">
          <SkeletonRows rows={4} />
        </div>
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : q.data.items.length === 0 ? (
        <div className="card">
          <EmptyState title="No drivers" body="Drivers are created with the workspace seed in this demo." />
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Driver</th>
                <th scope="col">Shift</th>
                <th scope="col">Availability</th>
                <th scope="col">Last position</th>
                <th scope="col" className="num">
                  Active
                </th>
                <th scope="col" className="num">
                  Delivered
                </th>
                <th scope="col">App</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((d) => {
                const f = d.position ? freshnessOf(d.position.recorded_at, s, now) : null;
                return (
                  <tr key={d.id}>
                    <td>
                      <div className="row" style={{ gap: 10 }}>
                        <Avatar name={d.display_name} stale={f === "stale"} />
                        <div>
                          <Link to={`/drivers/${d.id}`} style={{ fontWeight: 500 }}>
                            {d.display_name}
                          </Link>
                          <div className="muted" style={{ fontSize: 12 }}>
                            {d.vehicle ? d.vehicle.label : "No vehicle"}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="nowrap">
                      <DriverStatus d={d} />
                      {d.shift && (
                        <div className="muted tabular" style={{ fontSize: 12, marginTop: 2 }}>
                          {time(d.shift.starts_at)}–{time(d.shift.ends_at)}
                        </div>
                      )}
                    </td>
                    <td>{canWrite ? <AvailabilitySelect d={d} /> : humanize(d.availability)}</td>
                    <td className="nowrap">
                      {d.position && f ? (
                        <>
                          <FreshnessTag freshness={f} age={age(d.position.recorded_at, now)} />
                          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                            {humanize(d.position.source)}
                          </div>
                        </>
                      ) : (
                        <span className="muted">None shared</span>
                      )}
                    </td>
                    <td className="num tabular">{d.workload.active}</td>
                    <td className="num tabular">{d.workload.delivered_today}</td>
                    <td>
                      {d.app_online ? (
                        <span className="pill tone-ok">Connected</span>
                      ) : (
                        <span className="pill tone-neutral">Offline</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
