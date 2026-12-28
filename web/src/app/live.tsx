import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { RealtimeClient, type ConnState, type ServerMessage, type Welcome } from "../lib/realtime";
import { api } from "../lib/api";
import type { Board, Conflict, Driver, Order, Position } from "../lib/types";

interface LiveApi {
  state: ConnState;
  detail?: string;
  lastEventAt: number | null;
  reconnect: () => void;
}

const Ctx = createContext<LiveApi>({ state: "connecting", lastEventAt: null, reconnect: () => {} });

/** Upsert by id, keeping the higher version when both sides carry one. */
function upsert<T extends { id: string; version?: number }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const cur = list[i]!;
  if (cur.version !== undefined && item.version !== undefined && item.version < cur.version) return list;
  const next = list.slice();
  next[i] = item;
  return next;
}

export function applyEvent(qc: QueryClient, m: ServerMessage, invalidate: (key: unknown[]) => void) {
  const patchBoard = (fn: (b: Board) => Board) => qc.setQueryData<Board>(["board"], (b) => (b ? fn(b) : b));
  switch (m.type) {
    case "order.created":
    case "order.updated": {
      const o = m.data as Order;
      patchBoard((b) => ({ ...b, orders: upsert(b.orders, o), head_seq: Math.max(b.head_seq, m.seq ?? 0) }));
      invalidate(["order", o.id]);
      invalidate(["orders"]);
      invalidate(["candidates"]);
      invalidate(["drivers"]);
      if (o.assigned_driver) invalidate(["driver", o.assigned_driver.id]);
      break;
    }
    case "order.proof_added": {
      const d = m.data as { order_id?: string };
      if (d.order_id) invalidate(["order", d.order_id]);
      break;
    }
    case "driver.locations": {
      const ps = (m.data as Position[]) ?? [];
      patchBoard((b) => ({
        ...b,
        drivers: b.drivers.map((d) => {
          const p = ps.find((x) => x.driver_id === d.id);
          if (!p) return d;
          if (d.position && new Date(d.position.recorded_at) >= new Date(p.recorded_at)) return d;
          return { ...d, position: p };
        }),
      }));
      break;
    }
    case "driver.updated": {
      const d = m.data as Driver;
      patchBoard((b) => ({
        ...b,
        drivers: b.drivers.map((x) => (x.id === d.id ? { ...d, position: d.position ?? x.position } : x)),
      }));
      invalidate(["driver", d.id]);
      invalidate(["drivers"]);
      break;
    }
    case "shift.updated": {
      invalidate(["board"]);
      invalidate(["drivers"]);
      const d = m.data as { driver_id?: string };
      if (d?.driver_id) invalidate(["driver", d.driver_id]);
      break;
    }
    case "conflict.opened":
    case "conflict.updated": {
      const c = m.data as Conflict;
      patchBoard((b) => ({
        ...b,
        conflicts: c.resolved_at ? b.conflicts.filter((x) => x.id !== c.id) : upsert(b.conflicts, c),
      }));
      invalidate(["conflicts"]);
      invalidate(["order", c.order_id]);
      break;
    }
    case "route.updated": {
      const r = m.data as { driver_id?: string };
      if (r?.driver_id) {
        invalidate(["route", r.driver_id]);
        invalidate(["driver", r.driver_id]);
      }
      break;
    }
    case "settings.updated":
      invalidate(["me"]);
      invalidate(["board"]);
      break;
    case "workspace.reset":
      void qc.invalidateQueries();
      break;
  }
}

export function LiveProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<ConnState>("connecting");
  const [detail, setDetail] = useState<string | undefined>();
  const [lastEventAt, setLastEventAt] = useState<number | null>(null);
  const client = useRef<RealtimeClient | null>(null);

  useEffect(() => {
    if (!enabled) return;
    // Coalesce invalidations so a burst of events causes one refetch per query.
    const pending = new Map<string, unknown[]>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const invalidate = (key: unknown[]) => {
      pending.set(JSON.stringify(key), key);
      if (!flushTimer)
        flushTimer = setTimeout(() => {
          flushTimer = null;
          for (const k of pending.values()) void qc.invalidateQueries({ queryKey: k });
          pending.clear();
        }, 250);
    };
    const rt = new RealtimeClient({
      initialSince: () => qc.getQueryData<Board>(["board"])?.head_seq ?? null,
      onEvent: (m) => {
        applyEvent(qc, m, invalidate);
        if (m.type !== "driver.locations") setLastEventAt(Date.now());
      },
      onWelcome: (w: Welcome) => {
        if (w.resume === "resync_required") void qc.invalidateQueries();
        else if (w.resume === "fresh") invalidate(["board"]);
      },
      onState: (s, d) => {
        setState(s);
        setDetail(d);
      },
      probeSession: async () => {
        try {
          await api.get("/api/v1/me");
          return true;
        } catch {
          qc.setQueryData(["me"], null);
          return false;
        }
      },
    });
    client.current = rt;
    rt.start();
    return () => {
      rt.stop();
      if (flushTimer) clearTimeout(flushTimer);
      client.current = null;
    };
  }, [enabled, qc]);

  const value = useMemo<LiveApi>(
    () => ({ state, detail, lastEventAt, reconnect: () => client.current?.reconnect() }),
    [state, detail, lastEventAt],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLive() {
  return useContext(Ctx);
}
