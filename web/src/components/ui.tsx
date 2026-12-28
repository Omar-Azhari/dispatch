import { useEffect, useId, useRef, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowUp,
  Ban,
  Check,
  ChevronsUp,
  Circle,
  CircleDot,
  Clock,
  Inbox,
  Loader2,
  MapPin,
  RefreshCw,
  Truck,
  WifiOff,
  X,
} from "lucide-react";
import { STATUS_LABEL, PRIORITY_LABEL, initials } from "../lib/format";
import type { OrderStatus, Priority } from "../lib/types";
import type { ConnState } from "../lib/realtime";
import { ApiError } from "../lib/api";

const STATUS_ICON: Record<OrderStatus, typeof Circle> = {
  pending: Circle,
  assigned: CircleDot,
  en_route: Truck,
  arrived: MapPin,
  delivered: Check,
  failed: AlertTriangle,
  cancelled: Ban,
};

export function StatusPill({ status }: { status: OrderStatus }) {
  const Icon = STATUS_ICON[status] ?? Circle;
  return (
    <span className={`pill st-${status}`}>
      <Icon size={12} strokeWidth={2.25} aria-hidden />
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function PriorityTag({ priority }: { priority: Priority }) {
  if (priority === "standard") return <span className="prio">Standard</span>;
  const Icon = priority === "urgent" ? ChevronsUp : ArrowUp;
  return (
    <span className={`prio prio-${priority}`}>
      <Icon size={13} strokeWidth={2.25} aria-hidden />
      {PRIORITY_LABEL[priority]}
    </span>
  );
}

export function Avatar({ name, stale, size }: { name: string; stale?: boolean; size?: "lg" }) {
  return (
    <span className={`avatar ${size === "lg" ? "avatar-lg" : ""} ${stale ? "is-stale" : ""}`} aria-hidden>
      {initials(name)}
    </span>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <Loader2 size={size} className="spin" aria-hidden />;
}

export function Skeleton({
  w = "100%",
  h = 14,
  style,
}: {
  w?: number | string;
  h?: number;
  style?: React.CSSProperties;
}) {
  return <span className="skel" style={{ width: w, height: h, ...style }} aria-hidden />;
}

export function SkeletonRows({ rows = 6 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading" style={{ padding: 14, display: "grid", gap: 14 }}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} style={{ display: "grid", gap: 6 }}>
          <Skeleton w={`${50 + ((i * 17) % 40)}%`} />
          <Skeleton w={`${30 + ((i * 23) % 30)}%`} h={11} />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({
  title,
  body,
  icon,
  action,
}: {
  title: string;
  body?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="state">
      <div className="icon">{icon ?? <Inbox size={18} aria-hidden />}</div>
      <h3>{title}</h3>
      {body && <p>{body}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry, title }: { error: unknown; onRetry?: () => void; title?: string }) {
  const e = error instanceof ApiError ? error : null;
  const offline = e?.isNetwork;
  return (
    <div className="state state-bad" role="alert">
      <div className="icon">
        {offline ? <WifiOff size={18} aria-hidden /> : <AlertTriangle size={18} aria-hidden />}
      </div>
      <h3>{title ?? (offline ? "Can't reach the server" : "Something went wrong")}</h3>
      <p>
        {e?.message ?? "The request failed."}
        {e?.requestId && (
          <>
            {" "}
            <span className="muted">Reference {e.requestId.slice(0, 8)}.</span>
          </>
        )}
      </p>
      {onRetry && (
        <button className="btn" type="button" onClick={onRetry}>
          <RefreshCw size={14} aria-hidden /> Try again
        </button>
      )}
    </div>
  );
}

const CONN_LABEL: Record<ConnState, string> = {
  connecting: "Connecting",
  live: "Live",
  reconnecting: "Reconnecting",
  offline: "Offline",
  stale: "Updates delayed",
};

export function ConnBadge({ state, onRetry }: { state: ConnState; onRetry?: () => void }) {
  const clickable = state !== "live" && onRetry;
  const content = (
    <>
      <span className="dot" aria-hidden />
      {CONN_LABEL[state]}
    </>
  );
  if (clickable)
    return (
      <button
        type="button"
        className={`conn conn-${state}`}
        onClick={onRetry}
        title="Reconnect now"
        style={{ cursor: "pointer" }}
      >
        {content}
      </button>
    );
  return (
    <span className={`conn conn-${state}`} role="status" aria-live="polite">
      {content}
    </span>
  );
}

export function FreshnessTag({ freshness, age }: { freshness: "live" | "recent" | "stale"; age: string }) {
  if (freshness === "live") return <span className="pill tone-ok">Live · {age}</span>;
  if (freshness === "recent") return <span className="pill tone-neutral">{age}</span>;
  return (
    <span className="pill tone-warn">
      <Clock size={12} aria-hidden /> Stale · {age}
    </span>
  );
}

interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}

/** Native <dialog>: focus trapping, Escape and inert background come from the platform. */
export function Dialog({ open, title, onClose, children, footer, wide }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d || !open) return;
    // Remember what had focus, so it can be restored however the dialog goes away: closed in
    // place, or unmounted by its parent (which the native dialog does not handle).
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!d.open) d.showModal();
    return () => {
      if (d.open) d.close();
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`dialog ${wide ? "dialog-wide" : ""}`}
      aria-labelledby={titleId}
      // No onClose handler: the effect cleanup calls close(), which must not ask the parent to
      // close again. Escape arrives as "cancel"; the close button calls onClose directly.
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {open && (
        <>
          <div className="dialog-head">
            <h2 id={titleId}>{title}</h2>
            <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="Close">
              <X size={16} aria-hidden />
            </button>
          </div>
          <div className="dialog-body">{children}</div>
          {footer && <div className="dialog-foot">{footer}</div>}
        </>
      )}
    </dialog>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: string;
  hint?: ReactNode;
  error?: string;
  children: (id: string, describedBy: string | undefined) => ReactNode;
  className?: string;
}) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const described = [hintId, errId].filter(Boolean).join(" ") || undefined;
  return (
    <div className={`field ${className ?? ""}`}>
      <label htmlFor={id}>{label}</label>
      {children(id, described)}
      {hint && (
        <div className="hint" id={hintId}>
          {hint}
        </div>
      )}
      {error && (
        <div className="field-error" id={errId}>
          {error}
        </div>
      )}
    </div>
  );
}

export function DemoFlag() {
  return <span className="demo-flag">Synthetic demo data</span>;
}
