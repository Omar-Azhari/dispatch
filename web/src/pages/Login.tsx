import { useState, type FormEvent } from "react";
import { useNavigate, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { useSession } from "../app/session";
import { BrandMark } from "../app/Shell";
import { api, ApiError } from "../lib/api";
import { Field, Spinner } from "../components/ui";
import type { Meta } from "../lib/types";

function RouteLines() {
  // Abstract route network drawn in code: no stock imagery, no real map tiles.
  const stops = [
    [120, 520],
    [210, 430],
    [330, 470],
    [400, 360],
    [520, 390],
    [560, 260],
    [470, 180],
    [640, 140],
  ];
  const d = stops.map((p, i) => `${i ? "L" : "M"}${p[0]} ${p[1]}`).join(" ");
  return (
    <svg className="lines" viewBox="0 0 720 640" preserveAspectRatio="xMidYMid slice" aria-hidden>
      <g stroke="#2b3237" strokeWidth="1">
        {Array.from({ length: 19 }, (_, i) => (
          <line key={`v${i}`} x1={i * 40} y1="0" x2={i * 40} y2="640" />
        ))}
        {Array.from({ length: 17 }, (_, i) => (
          <line key={`h${i}`} x1="0" y1={i * 40} x2="720" y2={i * 40} />
        ))}
      </g>
      <path d="M40 600 C 200 540, 260 300, 420 260 S 640 120, 700 40" fill="none" stroke="#353d43" strokeWidth="10" />
      <path d={d} fill="none" stroke="#e8590c" strokeWidth="2.5" strokeDasharray="6 5" />
      {stops.map(([x, y], i) => (
        <g key={i}>
          <circle
            cx={x}
            cy={y}
            r={i === 3 ? 9 : 6}
            fill={i < 4 ? "#e8590c" : "#1f2529"}
            stroke={i < 4 ? "#1f2529" : "#8b9095"}
            strokeWidth="2"
          />
        </g>
      ))}
    </svg>
  );
}

export function LoginPage() {
  const { login } = useSession();
  const nav = useNavigate();
  const loc = useLocation();
  const meta = useQuery({
    queryKey: ["meta"],
    queryFn: () => api.get<Meta>("/api/v1/meta"),
    staleTime: Infinity,
    retry: 1,
  });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const me = await login(email.trim(), password);
      const from = (loc.state as { from?: string } | null)?.from;
      if (me.principal.role === "driver") nav("/driver", { replace: true });
      else nav(from && from !== "/login" ? from : "/board", { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err : new ApiError(0, "unknown", "Sign-in failed."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <section className="login-panel">
        <div className="login-form">
          <div className="row" style={{ gap: 10, marginBottom: 36 }}>
            <BrandMark />
            <strong style={{ fontSize: 17 }}>Dispatch</strong>
          </div>
          <h1 style={{ fontSize: 24, marginBottom: 6 }}>Sign in</h1>
          <p className="subtle" style={{ marginBottom: 24 }}>
            Dispatchers and viewers use this console. Drivers are sent to the driver view.
          </p>
          <form onSubmit={submit} className="stack" noValidate>
            {error && (
              <div className="banner banner-bad" role="alert">
                <div className="grow">
                  {error.code === "invalid_credentials"
                    ? "That email and password don't match an account."
                    : error.code === "rate_limited"
                      ? "Too many attempts. Wait a minute and try again."
                      : error.message}
                </div>
              </div>
            )}
            <Field label="Email">
              {(id) => (
                <input
                  id={id}
                  className="input"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  autoFocus
                />
              )}
            </Field>
            <Field label="Password">
              {(id) => (
                <input
                  id={id}
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              )}
            </Field>
            <button className="btn btn-primary btn-lg btn-block" type="submit" disabled={busy || !email || !password}>
              {busy ? <Spinner /> : null} Sign in {!busy && <ArrowRight size={16} aria-hidden />}
            </button>
          </form>
          {meta.data?.demo_mode && meta.data.demo_accounts && (
            <div className="demo-accounts">
              <div className="eyebrow" style={{ marginBottom: 8 }}>
                Demo accounts (synthetic). The shared demo password is in the README.
              </div>
              {meta.data.demo_accounts.map((a) => (
                <button key={a.email} type="button" onClick={() => setEmail(a.email)}>
                  <span className="mono">{a.email}</span>
                  <span className="muted">{a.role}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
      <aside className="login-side" aria-hidden>
        <RouteLines />
        <div className="copy">
          <h2>Assign, track and replan deliveries as the day changes.</h2>
          <p>
            Live positions with staleness shown, routes planned against windows and shift limits, and driver actions
            that sync safely after a dead zone.
          </p>
        </div>
      </aside>
    </div>
  );
}
