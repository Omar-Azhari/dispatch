import type { OrderStatus, Priority } from "./types";

export const STATUS_LABEL: Record<OrderStatus, string> = {
  pending: "Pending",
  assigned: "Assigned",
  en_route: "En route",
  arrived: "Arrived",
  delivered: "Delivered",
  failed: "Failed attempt",
  cancelled: "Cancelled",
};

export const STATUS_ORDER: OrderStatus[] = [
  "pending",
  "assigned",
  "en_route",
  "arrived",
  "delivered",
  "failed",
  "cancelled",
];

/** Marker fills on the map; text colours live in CSS (status-* classes) and meet AA on their tints. */
export const STATUS_MAP_COLOR: Record<OrderStatus, string> = {
  pending: "#7c838a",
  assigned: "#2f63b8",
  en_route: "#0e7f76",
  arrived: "#a86b12",
  delivered: "#2e7d47",
  failed: "#c03a2b",
  cancelled: "#a3a8ad",
};

export const PRIORITY_LABEL: Record<Priority, string> = {
  standard: "Standard",
  priority: "Priority",
  urgent: "Urgent",
};

export const ACTIVE: OrderStatus[] = ["assigned", "en_route", "arrived"];
export const TERMINAL: OrderStatus[] = ["delivered", "failed", "cancelled"];

const ALGORITHM_STEP: Record<string, string> = {
  nearest_neighbour: "nearest neighbour",
  "2opt": "2-opt",
  insertion_repair: "insertion repair",
};

/** Turns an algorithm code such as "nearest_neighbour+2opt" into "Nearest neighbour, 2-opt". */
export function algorithmLabel(code: string | null | undefined) {
  if (!code) return "";
  return humanize(
    code
      .split("+")
      .map((step) => ALGORITHM_STEP[step] ?? step.replace(/_/g, " "))
      .join(", "),
  );
}

export function humanize(code: string | null | undefined) {
  if (!code) return "";
  const s = code.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export const FAILURE_LABEL: Record<string, string> = {
  recipient_unavailable: "Recipient unavailable",
  access_issue: "Could not access building",
  address_issue: "Address problem",
  refused: "Refused by recipient",
  damaged: "Parcel damaged",
  unsafe_location: "Unsafe to deliver",
  vehicle_issue: "Vehicle issue",
  other: "Other",
};

export const CANCEL_LABEL: Record<string, string> = {
  customer_request: "Customer request",
  duplicate: "Duplicate order",
  address_invalid: "Address invalid",
  stock_issue: "Stock issue",
  other: "Other",
};

export const CONFLICT_LABEL: Record<string, string> = {
  reassigned: "Order was reassigned",
  cancelled: "Order was cancelled",
  invalid_transition: "Status no longer valid",
};

export function km(m: number | null | undefined, digits = 1) {
  if (m === null || m === undefined) return "–";
  return `${(m / 1000).toFixed(digits)} km`;
}

export function distanceShort(m: number | null | undefined) {
  if (m === null || m === undefined) return "–";
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}

export function pct(v: number | null | undefined) {
  return v === null || v === undefined ? "–" : `${Math.round(v)}%`;
}

export function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0]!.toUpperCase())
    .join("");
}

export function bytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
