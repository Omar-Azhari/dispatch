// Wire types for the Dispatch API (dispatch/api/internal/app). Field names match the Go JSON tags.
// Only the fields the driver app reads are listed; the server may send more.

export type OrderStatus =
  | 'pending'
  | 'assigned'
  | 'en_route'
  | 'arrived'
  | 'delivered'
  | 'failed'
  | 'cancelled';

export type FailureReason =
  | 'recipient_unavailable'
  | 'access_issue'
  | 'address_issue'
  | 'refused'
  | 'damaged'
  | 'unsafe_location'
  | 'vehicle_issue'
  | 'other';

export interface Place {
  label: string;
  lat: number;
  lng: number;
}

export interface TimeWindow {
  start: string;
  end: string;
}

export interface DriverOrder {
  id: string;
  reference: string;
  status: OrderStatus;
  priority: 'standard' | 'priority' | 'urgent' | string;
  dropoff: Place;
  window: TimeWindow;
  service_minutes: number;
  notes: string;
  recipient_placeholder: string;
  version: number;
  assigned_to_you: boolean;
  next_statuses: OrderStatus[];
  failure_reason: string | null;
  delivered_at: string | null;
  proof_count: number;
}

export interface Shift {
  id: string;
  status: 'scheduled' | 'active' | 'ended' | string;
  starts_at: string;
  ends_at: string;
  start_label: string;
  start_lat: number;
  start_lng: number;
  location_mode: 'simulated' | 'device' | null;
  location_consent_at: string | null;
  started_at: string | null;
  ended_at: string | null;
}

export interface Driver {
  id: string;
  display_name: string;
  availability: string;
  shift: Shift | null;
}

export interface Workspace {
  id: string;
  slug: string;
  name: string;
  timezone: string;
  is_demo: boolean;
}

export interface ScheduledStop {
  stop_id: string;
  reference: string;
  label: string;
  lat: number;
  lng: number;
  sequence: number;
  arrive_at: string;
  window_start: string;
  window_end: string;
  late: boolean;
}

export interface RoutePlan {
  id: string;
  version: number;
  status: string;
  stops: ScheduledStop[] | null;
  stale: boolean;
}

export interface ServerConflict {
  id: string;
  order_id: string;
  order_reference: string;
  client_event_id: string;
  attempted_status: OrderStatus;
  server_status: OrderStatus;
  current_status: OrderStatus;
  reason: string;
  occurred_at: string;
  detected_at: string;
  driver_ack_at: string | null;
  driver_note: string | null;
  resolved_at: string | null;
}

export interface DriverToday {
  driver: Driver;
  workspace: Workspace;
  shift: Shift | null;
  orders: DriverOrder[];
  route: RoutePlan | null;
  conflicts: ServerConflict[];
  failure_reasons: string[];
  server_time: string;
  head_seq: number;
}

export interface Principal {
  user_id: string;
  email: string;
  display_name: string;
  workspace_id: string;
  role: string;
  driver_id?: string;
}

export interface LoginResponse {
  principal: Principal;
  workspace: Workspace;
  expires_at: string;
  token?: string;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  request_id?: string;
}

// ---- sync ----

export interface SyncEventWire {
  client_event_id: string;
  order_id: string;
  to_status: OrderStatus;
  reason: string;
  note: string;
  occurred_at: string;
  base_version: number;
}

export interface SyncInputWire {
  device_id: string;
  source: 'driver_app';
  events: SyncEventWire[];
}

export type SyncOutcome = 'applied' | 'duplicate' | 'conflict' | 'rejected' | 'retry';

export interface SyncConflictInfo {
  id: string;
  reason: string;
  message: string;
  server_status: OrderStatus;
}

export interface SyncResultWire {
  client_event_id: string;
  outcome: SyncOutcome;
  order?: DriverOrder;
  conflict?: SyncConflictInfo;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  noop?: boolean;
}

export interface SyncResponseWire {
  results: SyncResultWire[];
  applied: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  retry: number;
  server_time: string;
}

// ---- locations ----

export interface LocationEventWire {
  event_id: string;
  recorded_at: string;
  lat: number;
  lng: number;
  accuracy_m?: number;
}

export interface LocationResultWire {
  received: number;
  accepted: number;
  duplicates: number;
  rejected: { event_id: string; code: string; message: string }[];
  projection_updated: boolean;
  out_of_order: number;
  source: string;
}

// ---- realtime ----

export interface WelcomeMessage {
  type: 'welcome';
  resume: 'fresh' | 'replayed' | 'resync_required';
  replayed: number;
  head_seq: number;
  role: string;
  server_time: string;
  client_id: string;
}

export interface RealtimeEvent {
  type: string;
  seq?: number;
  at?: string;
  data?: unknown;
}
