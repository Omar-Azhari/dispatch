import { useEffect, useState, useSyncExternalStore } from "react";
import { api, ApiError } from "../lib/api";
import type { SyncResponse } from "../lib/types";
import {
  AuthError,
  Outbox,
  RetryableError,
  openOutbox,
  type ProofJob,
  type Snapshot,
  type SyncEventBody,
  type Transport,
} from "./queue";

function retryable(e: unknown) {
  const err = e as ApiError;
  return err instanceof ApiError && (err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500);
}

export const webTransport: Transport = {
  async sync(deviceId: string, events: SyncEventBody[]) {
    try {
      return await api.post<SyncResponse>("/api/v1/driver/sync", { device_id: deviceId, source: "driver_web", events });
    } catch (e) {
      if (retryable(e)) throw new RetryableError((e as Error).message);
      if (e instanceof ApiError && e.status === 401) throw new AuthError(e.message);
      throw e;
    }
  },
  async upload(job: ProofJob) {
    const form = new FormData();
    form.set("kind", job.kind);
    form.set("client_event_id", job.client_event_id);
    form.set("file", job.blob, job.file_name);
    try {
      await api.upload(`/api/v1/driver/orders/${job.order_id}/proofs`, form);
    } catch (e) {
      if (retryable(e)) throw new RetryableError((e as Error).message);
      if (e instanceof ApiError && e.status === 401) throw new AuthError(e.message);
      throw e;
    }
  },
};

const EMPTY: Snapshot = {
  intents: [],
  proofs: [],
  syncing: false,
  paused: false,
  nextRetryAt: null,
  lastSyncAt: null,
  lastError: null,
};

/** One outbox per signed-in driver; IndexedDB is keyed by user id so drivers sharing a device never mix queues. */
export function useOutbox(userId: string) {
  const [box, setBox] = useState<Outbox | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let disposed = false;
    let ob: Outbox | null = null;
    openOutbox(userId)
      .then(async (db) => {
        ob = new Outbox(db, webTransport);
        await ob.init();
        if (disposed) return ob.dispose();
        setBox(ob);
        void ob.flush();
      })
      .catch((e: Error) => setError(`Offline storage is unavailable (${e.message}). Actions need a connection.`));
    const online = () => void ob?.flush();
    window.addEventListener("online", online);
    return () => {
      disposed = true;
      window.removeEventListener("online", online);
      ob?.dispose();
    };
  }, [userId]);
  const snap = useSyncExternalStore(
    (fn) => (box ? box.subscribe(fn) : () => {}),
    () => (box ? box.getSnapshot() : EMPTY),
  );
  return { box, snap, error };
}
