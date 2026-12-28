import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import type { Board, CandidateList, Freshness, Order, Settings } from "../lib/types";
import { useToast } from "./toast";

export function useBoard() {
  return useQuery({
    queryKey: ["board"],
    queryFn: ({ signal }) => api.get<Board>("/api/v1/board", signal),
    staleTime: 30_000,
    refetchInterval: 120_000, // safety net; realtime keeps it current between refetches
  });
}

export function useNow(intervalMs = 5000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** Recomputed on the client so "live" decays to "stale" without waiting for a refetch. */
export function freshnessOf(
  recordedAt: string,
  s: Pick<Settings, "live_within_s" | "stale_after_s">,
  now: number,
): Freshness {
  const age = (now - new Date(recordedAt).getTime()) / 1000;
  if (age <= s.live_within_s) return "live";
  if (age <= s.stale_after_s) return "recent";
  return "stale";
}

export function useCandidates(orderId: string | null) {
  return useQuery({
    queryKey: ["candidates", orderId],
    queryFn: ({ signal }) => api.get<CandidateList>(`/api/v1/orders/${orderId}/candidates`, signal),
    enabled: !!orderId,
    staleTime: 10_000,
  });
}

export function useAssign() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (v: { order: Order; driverId: string; driverName: string; reason?: string }) =>
      api.post<Order>(`/api/v1/orders/${v.order.id}/assign`, {
        driver_id: v.driverId,
        expected_version: v.order.version,
        reason: v.reason ?? "",
      }),
    onSuccess: (o, v) => {
      qc.setQueryData<Board>(["board"], (b) =>
        b ? { ...b, orders: b.orders.map((x) => (x.id === o.id ? o : x)) } : b,
      );
      void qc.invalidateQueries({ queryKey: ["order", o.id] });
      void qc.invalidateQueries({ queryKey: ["candidates", o.id] });
      toast.ok(`${o.reference} assigned to ${v.driverName}`);
    },
    onError: (e) => {
      const err = e as ApiError;
      if (err.code === "version_conflict") {
        void qc.invalidateQueries({ queryKey: ["board"] });
        void qc.invalidateQueries({ queryKey: ["order"] });
        toast.error(
          "This order changed while you were looking",
          "The latest version has been loaded. Check it and try again.",
        );
      } else toast.error("Assignment failed", err.message);
    },
  });
}

/** Window risk: active or pending, not yet arrived, and the window ends within 30 minutes (or has ended). */
export function atRisk(o: Order, now: number) {
  if (!["pending", "assigned", "en_route"].includes(o.status)) return false;
  return new Date(o.window.end).getTime() - now < 30 * 60_000;
}
