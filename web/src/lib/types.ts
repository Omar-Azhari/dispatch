// Types mirror the Go DTOs in api/internal/app. Times are RFC 3339 strings in UTC.

export type Role = "dispatcher" | "viewer" | "driver";
export type OrderStatus = "pending" | "assigned" | "en_route" | "arrived" | "delivered" | "failed" | "cancelled";
export type Priority = "standard" | "priority" | "urgent";

export interface Principal {
  user_id: string;
  email: string;
  display_name: string;
  workspace_id: string;
  role: Role;
  driver_id?: string;
}

export interface Settings {
  speed_kmh: number;
  detour_factor: number;
  live_within_s: number;
  stale_after_s: number;
  basemap: "openfreemap" | "schematic";
  reference_prefix: string;
}

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  timezone: string;
  is_demo: boolean;
  settings: Settings;
}

export interface Membership {
  workspace_id: string;
  workspace_slug: string;
  workspace_name: string;
  role: Role;
}

export interface Me {
  principal: Principal;
  workspace: Workspace;
  memberships: Membership[];
  csrf_token?: string;
  demo_mode: boolean;
}

export interface Place {
  label: string;
  lat: number;
  lng: number;
}

export interface TimeWindow {
  start: string;
  end: string;
}

export interface Order {
  id: string;
  reference: string;
  status: OrderStatus;
  priority: Priority;
  dropoff: Place;
  zone: { id: string; code: string; name: string } | null;
  window: TimeWindow;
  service_minutes: number;
  notes: string;
  recipient_placeholder: string;
  assigned_driver: { id: string; display_name: string } | null;
  attempt: number;
  version: number;
  failure_reason: string | null;
  failure_note: string | null;
  cancel_reason: string | null;
  arrived_at: string | null;
  delivered_at: string | null;
  failed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
  on_time: boolean | null;
}

export interface OrderPage {
  items: Order[];
  total: number;
  page: number;
  page_size: number;
  head_seq: number;
}

export interface Shift {
  id: string;
  status: "scheduled" | "active" | "ended";
  starts_at: string;
  ends_at: string;
  start_label: string;
  start_lat: number;
  start_lng: number;
  location_mode: "simulated" | "device" | null;
  location_consent_at: string | null;
  started_at: string | null;
  ended_at: string | null;
}

export type Freshness = "live" | "recent" | "stale";

export interface Position {
  driver_id: string;
  lat: number;
  lng: number;
  recorded_at: string;
  accuracy_m: number | null;
  source: string;
  age_s: number;
  freshness: Freshness;
}

export interface Driver {
  id: string;
  display_name: string;
  contact_placeholder: string;
  availability: "available" | "on_break" | "off_duty";
  vehicle: { label: string; kind: string; capacity_units: number } | null;
  has_login: boolean;
  shift: Shift | null;
  position: Position | null;
  workload: { active: number; delivered_today: number; failed_today: number };
  app_online: boolean;
}

export interface Conflict {
  id: string;
  order_id: string;
  order_reference: string;
  driver_id: string;
  driver_name: string;
  client_event_id: string;
  attempted_status: OrderStatus;
  server_status: OrderStatus;
  current_status: OrderStatus;
  reason: "reassigned" | "cancelled" | "invalid_transition" | string;
  occurred_at: string;
  detected_at: string;
  driver_ack_at: string | null;
  driver_note: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution: string | null;
  can_apply: boolean;
}

export interface SimDriverState {
  driver_id: string;
  name: string;
  target_reference?: string;
  distance_to_target_m: number;
  state: "moving" | "at_stop" | "idle";
  last_sent_at: string;
}

export interface SimStatus {
  running: boolean;
  started_at: string | null;
  stops_at: string | null;
  config: { speed_multiplier: number; interval_ms: number; chaos: boolean; duration_min: number };
  sent: number;
  accepted: number;
  duplicates_sent: number;
  out_of_order_sent: number;
  ignored_by_projection: number;
  errors: number;
  last_error?: string;
  drivers: SimDriverState[] | null;
  label: string;
}

export interface Zone {
  id: string;
  code: string;
  name: string;
  boundary: GeoJSON.Polygon;
}

export interface Board {
  workspace: Workspace;
  server_time: string;
  head_seq: number;
  orders: Order[];
  drivers: Driver[];
  zones: Zone[];
  conflicts: Conflict[];
  simulator: SimStatus;
}

export interface TimelineEntry {
  id: string;
  kind: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus | null;
  reason: string | null;
  note: string | null;
  actor_name: string | null;
  actor_role: string;
  driver_name: string | null;
  source: string;
  client_event_id: string | null;
  occurred_at: string;
  recorded_at: string;
  order_version: number;
}

export interface AssignmentEntry {
  driver_id: string;
  driver_name: string;
  assigned_by: string | null;
  assigned_at: string;
  ended_at: string | null;
  end_reason: string | null;
  order_version: number;
}

export interface Proof {
  id: string;
  kind: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  uploaded_by: string | null;
  created_at: string;
  url: string;
}

export interface AuditEntry {
  id: number;
  action: string;
  entity_type: string;
  entity_id: string | null;
  summary: string;
  actor_name: string | null;
  actor_role: string | null;
  correlation_id: string | null;
  created_at: string;
}

export interface OrderDetail {
  order: Order;
  timeline: TimelineEntry[];
  assignments: AssignmentEntry[];
  proofs: Proof[];
  conflicts: Conflict[];
  audit: AuditEntry[];
  allowed_actions: {
    assign: boolean;
    reassign: boolean;
    unassign: boolean;
    cancel: boolean;
    requeue: boolean;
    edit: boolean;
    edit_stop: boolean;
  };
}

export interface Eligibility {
  eligible: boolean;
  code?: string;
  reason?: string;
}

export interface Candidate {
  driver_id: string;
  display_name: string;
  availability: string;
  vehicle_kind: string | null;
  active_orders: number;
  distance_m: number | null;
  distance_basis: "live_position" | "shift_start" | "shift_start_position_stale" | "unknown";
  basis_at: string | null;
  shift: Shift | null;
  eligibility: Eligibility;
  rank: number;
}

export interface CandidateList {
  order_id: string;
  metric: string;
  candidates: Candidate[];
}

export interface ScheduledStop {
  stop_id: string;
  reference: string;
  label: string;
  lat: number;
  lng: number;
  sequence: number;
  leg_distance_m: number;
  leg_duration_s: number;
  arrive_at: string;
  service_start_at: string;
  depart_at: string;
  wait_s: number;
  window_start: string;
  window_end: string;
  late: boolean;
  late_by_s: number;
  past_shift_end: boolean;
}

export interface Schedule {
  stops: ScheduledStop[] | null;
  total_distance_m: number;
  total_duration_s: number;
  end_at: string;
  late_count: number;
  shift_overrun: boolean;
}

export interface Unassigned {
  stop_id: string;
  reference: string;
  code: string;
  reason: string;
}

export interface RouteSummary {
  label: string;
  served: number;
  late: number;
  unassigned: number;
  total_distance_m: number;
  total_duration_s: number;
  end_at: string;
  shift_overrun: boolean;
}

export interface RoutingSource {
  kind: "straight_line_estimate" | "osrm_road_network";
  label: string;
  speed_kmh?: number;
  detour_factor?: number;
  fallback?: string;
  traffic: boolean;
}

export interface PlanVariant {
  label: string;
  algorithm: string;
  schedule: Schedule;
  unassigned: Unassigned[] | null;
  summary: RouteSummary;
  steps?: string[];
  order_ids: string[];
}

export interface RouteProposal {
  driver_id: string;
  driver_name: string;
  start: { label: string; lat: number; lng: number; basis: string; at: string; detail: string };
  assumptions: {
    source: RoutingSource;
    open_route: boolean;
    service_rule: string;
    window_rule: string;
    shift_end: string | null;
    optimality: string;
  };
  baseline: PlanVariant;
  proposed: PlanVariant;
  distance_delta_m: number;
  duration_delta_s: number;
  computed_at: string;
  stop_count: number;
}

export interface RoutePlan {
  id: string;
  driver_id: string;
  version: number;
  status: string;
  origin: string;
  algorithm: string;
  routing_source: RoutingSource;
  assumptions: unknown;
  stops: ScheduledStop[];
  unassigned: Unassigned[] | null;
  comparison: unknown;
  total_distance_m: number;
  total_duration_s: number;
  start_at: string;
  created_by: string | null;
  created_at: string;
  stale?: boolean;
  stale_reasons?: string[];
}

export interface DriverDetail {
  driver: Driver;
  orders: Order[];
  route: RoutePlan | null;
  shifts: Shift[];
  sync_log: {
    device_id: string;
    received: number;
    applied: number;
    duplicates: number;
    conflicts: number;
    rejected: number;
    created_at: string;
  }[];
}

export interface DayStats {
  date: string;
  delivered: number;
  failed: number;
  cancelled: number;
  on_time: number;
  on_time_pct: number | null;
}

export interface DriverStats {
  driver_id: string;
  display_name: string;
  delivered: number;
  failed: number;
  on_time: number;
  on_time_pct: number | null;
  shift_minutes: number;
  recorded_distance_m: number;
  planned_distance_m: number;
  fixes: number;
}

export interface Report {
  from: string;
  to: string;
  timezone: string;
  totals: DayStats;
  by_day: DayStats[];
  by_driver: DriverStats[];
  failure_reasons: { reason: string; count: number }[];
  conflicts: number;
  definitions: Record<string, string>;
  generated_at: string;
}

export interface HistoryPage {
  items: AuditEntry[];
  next_before: number | null;
}

export interface NotificationRow {
  id: string;
  recipient: string;
  kind: string;
  title: string;
  channel: string;
  status: "queued" | "delivered" | "failed";
  attempts: number;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

export interface Meta {
  demo_mode: boolean;
  routing: string;
  broker: string;
  storage: string;
  max_proof_bytes: number;
  demo_accounts: { email: string; role: Role; workspace: string }[] | null;
}

// Driver client
export interface DriverOrder {
  id: string;
  reference: string;
  status: OrderStatus;
  priority: Priority;
  dropoff: Place;
  window: TimeWindow;
  service_minutes: number;
  notes: string;
  recipient_placeholder: string;
  version: number;
  assigned_to_you: boolean;
  next_statuses: OrderStatus[] | null;
  failure_reason: string | null;
  delivered_at: string | null;
  proof_count: number;
}

export interface DriverToday {
  driver: Driver;
  workspace: Workspace;
  shift: Shift | null;
  orders: DriverOrder[];
  route: RoutePlan | null;
  conflicts: Conflict[];
  failure_reasons: string[];
  server_time: string;
  head_seq: number;
}

export interface SyncResult {
  client_event_id: string;
  outcome: "applied" | "duplicate" | "conflict" | "rejected" | "retry";
  order?: DriverOrder;
  conflict?: { id: string; reason: string; message: string; server_status: OrderStatus };
  error?: { code: string; message: string; details?: Record<string, unknown> };
  noop?: boolean;
}

export interface SyncResponse {
  results: SyncResult[];
  applied: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  retry: number;
  server_time: string;
}
