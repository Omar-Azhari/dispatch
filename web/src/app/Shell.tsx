import { useEffect, useState, type ReactNode } from "react";
import { NavLink, Outlet, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, History, LayoutDashboard, LogOut, Menu, Package, Route, Settings, Users } from "lucide-react";
import { useSession, useMe } from "./session";
import { useLive } from "./live";
import { ConnBadge } from "../components/ui";
import { clock, zoneAbbrev } from "../lib/time";
import { api } from "../lib/api";
import type { Board } from "../lib/types";

export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="6" fill="#1d2329" />
      <path d="M9 9h7.5a7 7 0 0 1 0 14H9z" fill="none" stroke="#f6f5f2" strokeWidth="3" />
      <circle cx="16.5" cy="16" r="2.6" fill="#e8590c" />
    </svg>
  );
}

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <span className="clock tabular" title="Workspace time (Australia/Melbourne)">
      {clock(now)} {zoneAbbrev(now)}
    </span>
  );
}

const TITLES: [RegExp, string][] = [
  [/^\/board/, "Live board"],
  [/^\/orders\/[^/]+/, "Order"],
  [/^\/orders/, "Orders"],
  [/^\/drivers\/[^/]+/, "Driver"],
  [/^\/drivers/, "Drivers"],
  [/^\/routes/, "Routes"],
  [/^\/history/, "History"],
  [/^\/settings/, "Settings"],
];

export function Shell({ children }: { children?: ReactNode }) {
  const me = useMe();
  const { logout } = useSession();
  const live = useLive();
  const loc = useLocation();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [loc.pathname]);
  const board = useQuery({
    queryKey: ["board"],
    queryFn: ({ signal }) => api.get<Board>("/api/v1/board", signal),
    staleTime: 30_000,
  });
  const openConflicts = board.data?.conflicts.length ?? 0;
  const title = TITLES.find(([re]) => re.test(loc.pathname))?.[1] ?? "Dispatch";

  const nav: { to: string; label: string; icon: typeof Package; count?: number }[] = [
    { to: "/board", label: "Live board", icon: LayoutDashboard, count: openConflicts || undefined },
    { to: "/orders", label: "Orders", icon: Package },
    { to: "/drivers", label: "Drivers", icon: Users },
    { to: "/routes", label: "Routes", icon: Route },
    { to: "/history", label: "History", icon: BarChart3 },
    { to: "/settings", label: "Settings", icon: Settings },
  ];

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      {open && <div className="scrim" onClick={() => setOpen(false)} aria-hidden />}
      <aside className={`sidebar ${open ? "is-open" : ""}`} aria-label="Primary">
        <NavLink to="/board" className="brand" aria-label="Dispatch, go to live board">
          <BrandMark />
          <span>Dispatch</span>
        </NavLink>
        <div className="ws-switch">
          <div className="ws-name">{me.workspace.name}</div>
          <div className="ws-meta">
            {me.principal.display_name} · {me.principal.role === "viewer" ? "Viewer (read only)" : "Dispatcher"}
          </div>
        </div>
        <nav className="nav">
          {nav.map((n) => (
            <NavLink key={n.to} to={n.to} title={n.label}>
              <n.icon size={18} aria-hidden />
              <span>{n.label}</span>
              {n.count ? (
                <span className="count" aria-label={`${n.count} open conflicts`}>
                  {n.count}
                </span>
              ) : null}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div>Fictional deliveries and simulated drivers. No real people or addresses.</div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ marginTop: 10, marginLeft: -10 }}
            onClick={() => void logout()}
          >
            <LogOut size={14} aria-hidden /> Sign out
          </button>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <button
            type="button"
            className="btn btn-ghost btn-icon menu-btn"
            aria-label="Open navigation"
            onClick={() => setOpen(true)}
          >
            <Menu size={18} aria-hidden />
          </button>
          <h1>{title}</h1>
          <div className="spacer" />
          {board.data?.simulator.running && (
            <span className="pill tone-info hide-sm" title={board.data.simulator.label}>
              Simulator running
            </span>
          )}
          <ConnBadge state={live.state} onRetry={live.reconnect} />
          <Clock />
          <NavLink
            to="/history?tab=audit"
            className="btn btn-ghost btn-icon hide-sm"
            title="Audit log"
            aria-label="Audit log"
          >
            <History size={16} aria-hidden />
          </NavLink>
        </header>
        <main id="main" className="content" tabIndex={-1}>
          {children ?? <Outlet />}
        </main>
      </div>
    </div>
  );
}
