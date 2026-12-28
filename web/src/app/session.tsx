import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, api, onSessionExpired, setCsrfToken } from "../lib/api";
import { setDisplayZone } from "../lib/time";
import type { Me } from "../lib/types";

interface SessionApi {
  me: Me | null;
  loading: boolean;
  error: ApiError | null;
  login: (email: string, password: string) => Promise<Me>;
  logout: () => Promise<void>;
  refresh: () => void;
}

const Ctx = createContext<SessionApi | null>(null);

async function fetchMe(): Promise<Me | null> {
  try {
    const me = await api.get<Me>("/api/v1/me");
    setCsrfToken(me.csrf_token);
    setDisplayZone(me.workspace.timezone);
    return me;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["me"], queryFn: fetchMe, staleTime: 5 * 60_000, retry: 1 });

  useEffect(() => {
    onSessionExpired(() => {
      setCsrfToken(null);
      qc.setQueryData(["me"], null);
    });
  }, [qc]);

  const login = useCallback(
    async (email: string, password: string) => {
      const res = await api.post<{ csrf_token?: string }>("/api/v1/auth/login", { email, password, client: "web" });
      setCsrfToken(res.csrf_token);
      // Drop data from any previous session, but keep the ["me"] query (and its observers) alive.
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      const me = await fetchMe();
      if (!me) throw new ApiError(401, "unauthenticated", "Sign-in did not stick. Check that cookies are enabled.");
      qc.setQueryData(["me"], me);
      return me;
    },
    [qc],
  );

  const logout = useCallback(async () => {
    try {
      await api.post("/api/v1/auth/logout");
    } finally {
      setCsrfToken(null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      qc.setQueryData(["me"], null);
    }
  }, [qc]);

  const value = useMemo<SessionApi>(
    () => ({
      me: q.data ?? null,
      loading: q.isPending,
      error: q.error instanceof ApiError ? q.error : q.error ? new ApiError(0, "unknown", String(q.error)) : null,
      login,
      logout,
      refresh: () => void q.refetch(),
    }),
    [q, login, logout],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const v = useContext(Ctx);
  if (!v) throw new Error("SessionProvider missing");
  return v;
}

export function useMe(): Me {
  const { me } = useSession();
  if (!me) throw new Error("useMe outside an authenticated route");
  return me;
}

export function useCanWrite() {
  return useSession().me?.principal.role === "dispatcher";
}
