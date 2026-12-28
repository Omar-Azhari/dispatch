-- Dispatch initial schema.
-- All timestamps are timestamptz (stored as UTC). Coordinates are PostGIS geography(Point, 4326).
-- Tenant isolation: every tenant-owned row carries workspace_id, and cross-row references use
-- composite foreign keys (id, workspace_id) so a row can never point at another tenant's data.

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE workspaces (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{3,40}$'),
    name        text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
    timezone    text NOT NULL DEFAULT 'Australia/Melbourne',
    settings    jsonb NOT NULL DEFAULT '{}'::jsonb,
    is_demo     boolean NOT NULL DEFAULT false,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email          citext NOT NULL UNIQUE,
    display_name   text NOT NULL,
    password_hash  text NOT NULL,
    disabled_at    timestamptz,
    created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role          text NOT NULL CHECK (role IN ('dispatcher', 'driver', 'viewer')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE sessions (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    token_hash    bytea NOT NULL UNIQUE,
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind          text NOT NULL CHECK (kind IN ('cookie', 'bearer')),
    csrf_token    text NOT NULL,
    user_agent    text NOT NULL DEFAULT '',
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_seen_at  timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    revoked_at    timestamptz
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expiry_idx ON sessions (expires_at);

CREATE TABLE vehicles (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    label           text NOT NULL,
    kind            text NOT NULL CHECK (kind IN ('cargo_bike', 'car', 'van')),
    capacity_units  integer NOT NULL CHECK (capacity_units > 0),
    UNIQUE (workspace_id, label),
    UNIQUE (id, workspace_id)
);

CREATE TABLE drivers (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id         uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id              uuid REFERENCES users(id) ON DELETE SET NULL,
    display_name         text NOT NULL,
    contact_placeholder  text NOT NULL DEFAULT '',
    vehicle_id           uuid,
    availability         text NOT NULL DEFAULT 'available'
                         CHECK (availability IN ('available', 'on_break', 'off_duty')),
    created_at           timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, user_id),
    UNIQUE (id, workspace_id),
    FOREIGN KEY (vehicle_id, workspace_id) REFERENCES vehicles (id, workspace_id)
);

CREATE TABLE shifts (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id         uuid NOT NULL,
    driver_id            uuid NOT NULL,
    starts_at            timestamptz NOT NULL,
    ends_at              timestamptz NOT NULL,
    status               text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'active', 'ended')),
    start_label          text NOT NULL,
    start_point          geography(Point, 4326) NOT NULL,
    location_mode        text CHECK (location_mode IN ('simulated', 'device')),
    location_consent_at  timestamptz,
    started_at           timestamptz,
    ended_at             timestamptz,
    CHECK (ends_at > starts_at),
    CHECK (ends_at - starts_at <= interval '14 hours'),
    CHECK (status <> 'active' OR (started_at IS NOT NULL AND location_mode IS NOT NULL AND location_consent_at IS NOT NULL)),
    UNIQUE (id, workspace_id),
    FOREIGN KEY (driver_id, workspace_id) REFERENCES drivers (id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX shifts_one_active_per_driver ON shifts (driver_id) WHERE status = 'active';
CREATE INDEX shifts_driver_time_idx ON shifts (driver_id, starts_at DESC);

CREATE TABLE zones (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    code          text NOT NULL,
    name          text NOT NULL,
    boundary      geography(Polygon, 4326) NOT NULL,
    UNIQUE (workspace_id, code),
    UNIQUE (id, workspace_id)
);
CREATE INDEX zones_boundary_idx ON zones USING gist (boundary);

CREATE TABLE orders (
    id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id           uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    reference              text NOT NULL CHECK (reference ~ '^[A-Z0-9-]{3,24}$'),
    status                 text NOT NULL DEFAULT 'pending'
                           CHECK (status IN ('pending', 'assigned', 'en_route', 'arrived', 'delivered', 'failed', 'cancelled')),
    priority               text NOT NULL DEFAULT 'standard' CHECK (priority IN ('standard', 'priority', 'urgent')),
    dropoff_label          text NOT NULL CHECK (length(dropoff_label) BETWEEN 3 AND 120),
    dropoff_point          geography(Point, 4326) NOT NULL,
    zone_id                uuid,
    window_start           timestamptz NOT NULL,
    window_end             timestamptz NOT NULL,
    service_minutes        integer NOT NULL DEFAULT 5 CHECK (service_minutes BETWEEN 1 AND 120),
    notes                  text NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
    recipient_placeholder  text NOT NULL DEFAULT '' CHECK (length(recipient_placeholder) <= 80),
    assigned_driver_id     uuid,
    attempt                integer NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 10),
    version                integer NOT NULL DEFAULT 1,
    failure_reason         text,
    failure_note           text,
    cancel_reason          text,
    arrived_at             timestamptz,
    delivered_at           timestamptz,
    failed_at              timestamptz,
    cancelled_at           timestamptz,
    created_by             uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now(),
    CHECK (window_end > window_start),
    CHECK (status <> 'pending' OR assigned_driver_id IS NULL),
    CHECK (status NOT IN ('assigned', 'en_route', 'arrived', 'delivered') OR assigned_driver_id IS NOT NULL),
    UNIQUE (workspace_id, reference),
    UNIQUE (id, workspace_id),
    FOREIGN KEY (assigned_driver_id, workspace_id) REFERENCES drivers (id, workspace_id),
    FOREIGN KEY (zone_id, workspace_id) REFERENCES zones (id, workspace_id)
);
CREATE INDEX orders_ws_status_idx ON orders (workspace_id, status);
CREATE INDEX orders_ws_window_idx ON orders (workspace_id, window_start);
CREATE INDEX orders_driver_active_idx ON orders (assigned_driver_id)
    WHERE status IN ('assigned', 'en_route', 'arrived');
CREATE INDEX orders_dropoff_idx ON orders USING gist (dropoff_point);
CREATE INDEX orders_search_idx ON orders USING gin ((reference || ' ' || dropoff_label) gin_trgm_ops);

-- Assignment history. The partial unique index makes a second open assignment for the same
-- order impossible even if application-level checks were bypassed.
CREATE TABLE assignments (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id   uuid NOT NULL,
    order_id       uuid NOT NULL,
    driver_id      uuid NOT NULL,
    assigned_by    uuid REFERENCES users(id) ON DELETE SET NULL,
    assigned_at    timestamptz NOT NULL DEFAULT now(),
    ended_at       timestamptz,
    end_reason     text,
    order_version  integer NOT NULL,
    FOREIGN KEY (order_id, workspace_id) REFERENCES orders (id, workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (driver_id, workspace_id) REFERENCES drivers (id, workspace_id)
);
CREATE UNIQUE INDEX assignments_one_open_idx ON assignments (order_id) WHERE ended_at IS NULL;
CREATE INDEX assignments_driver_idx ON assignments (driver_id, assigned_at DESC);

-- State timeline for an order. Driver-originated rows carry the client-generated event id.
CREATE TABLE delivery_events (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id     uuid NOT NULL,
    order_id         uuid NOT NULL,
    client_event_id  text,
    actor_user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
    actor_role       text NOT NULL,
    driver_id        uuid,
    kind             text NOT NULL,
    from_status      text,
    to_status        text,
    reason           text,
    note             text,
    occurred_at      timestamptz NOT NULL,
    recorded_at      timestamptz NOT NULL DEFAULT now(),
    source           text NOT NULL CHECK (source IN ('dashboard', 'driver_app', 'driver_web', 'system', 'simulator')),
    order_version    integer NOT NULL,
    FOREIGN KEY (order_id, workspace_id) REFERENCES orders (id, workspace_id) ON DELETE CASCADE,
    UNIQUE (workspace_id, client_event_id)
);
CREATE INDEX delivery_events_order_idx ON delivery_events (order_id, recorded_at);
CREATE INDEX delivery_events_ws_time_idx ON delivery_events (workspace_id, recorded_at DESC);

-- Idempotency record for every driver-submitted intent, whatever its outcome.
CREATE TABLE sync_results (
    workspace_id     uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    client_event_id  text NOT NULL CHECK (length(client_event_id) BETWEEN 8 AND 64),
    driver_id        uuid NOT NULL,
    order_id         uuid,
    outcome          text NOT NULL CHECK (outcome IN ('applied', 'conflict', 'rejected')),
    response         jsonb NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, client_event_id)
);

CREATE TABLE sync_conflicts (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      uuid NOT NULL,
    order_id          uuid NOT NULL,
    driver_id         uuid NOT NULL,
    client_event_id   text NOT NULL,
    attempted_status  text NOT NULL,
    server_status     text NOT NULL,
    reason            text NOT NULL,
    occurred_at       timestamptz NOT NULL,
    detected_at       timestamptz NOT NULL DEFAULT now(),
    driver_ack_at     timestamptz,
    driver_note       text,
    resolved_at       timestamptz,
    resolved_by       uuid REFERENCES users(id) ON DELETE SET NULL,
    resolution        text,
    FOREIGN KEY (order_id, workspace_id) REFERENCES orders (id, workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (driver_id, workspace_id) REFERENCES drivers (id, workspace_id) ON DELETE CASCADE,
    UNIQUE (workspace_id, client_event_id)
);
CREATE INDEX sync_conflicts_open_idx ON sync_conflicts (workspace_id) WHERE resolved_at IS NULL;

CREATE TABLE sync_attempts (
    id            bigserial PRIMARY KEY,
    workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    driver_id     uuid NOT NULL,
    device_id     text NOT NULL,
    received      integer NOT NULL,
    applied       integer NOT NULL,
    duplicates    integer NOT NULL,
    conflicts     integer NOT NULL,
    rejected      integer NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sync_attempts_ws_time_idx ON sync_attempts (workspace_id, created_at DESC);

-- Location history (append only, deduplicated per driver by event id) and the newest-position projection.
CREATE TABLE driver_location_events (
    id            bigserial PRIMARY KEY,
    workspace_id  uuid NOT NULL,
    driver_id     uuid NOT NULL,
    shift_id      uuid NOT NULL,
    event_id      uuid NOT NULL,
    recorded_at   timestamptz NOT NULL,
    received_at   timestamptz NOT NULL DEFAULT now(),
    point         geography(Point, 4326) NOT NULL,
    accuracy_m    real CHECK (accuracy_m IS NULL OR (accuracy_m >= 0 AND accuracy_m <= 10000)),
    speed_mps     real CHECK (speed_mps IS NULL OR (speed_mps >= 0 AND speed_mps <= 70)),
    heading_deg   real CHECK (heading_deg IS NULL OR (heading_deg >= 0 AND heading_deg < 360)),
    source        text NOT NULL CHECK (source IN ('simulated', 'device')),
    FOREIGN KEY (driver_id, workspace_id) REFERENCES drivers (id, workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (shift_id, workspace_id) REFERENCES shifts (id, workspace_id) ON DELETE CASCADE,
    UNIQUE (driver_id, event_id)
);
CREATE INDEX dle_driver_time_idx ON driver_location_events (workspace_id, driver_id, recorded_at DESC);
CREATE INDEX dle_shift_time_idx ON driver_location_events (shift_id, recorded_at);
CREATE INDEX dle_received_idx ON driver_location_events (received_at);
CREATE INDEX dle_point_idx ON driver_location_events USING gist (point);

CREATE TABLE driver_positions (
    driver_id     uuid PRIMARY KEY,
    workspace_id  uuid NOT NULL,
    shift_id      uuid NOT NULL,
    event_id      uuid NOT NULL,
    point         geography(Point, 4326) NOT NULL,
    recorded_at   timestamptz NOT NULL,
    received_at   timestamptz NOT NULL DEFAULT now(),
    accuracy_m    real,
    source        text NOT NULL,
    FOREIGN KEY (driver_id, workspace_id) REFERENCES drivers (id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX driver_positions_point_idx ON driver_positions USING gist (point);

CREATE TABLE route_plans (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id      uuid NOT NULL,
    driver_id         uuid NOT NULL,
    version           integer NOT NULL,
    status            text NOT NULL CHECK (status IN ('active', 'superseded')),
    origin            text NOT NULL CHECK (origin IN ('proposed', 'manual')),
    algorithm         text NOT NULL,
    routing_source    text NOT NULL,
    assumptions       jsonb NOT NULL,
    stops             jsonb NOT NULL,
    unassigned        jsonb NOT NULL,
    comparison        jsonb,
    total_distance_m  integer NOT NULL,
    total_duration_s  integer NOT NULL,
    start_at          timestamptz NOT NULL,
    created_by        uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at        timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (driver_id, workspace_id) REFERENCES drivers (id, workspace_id) ON DELETE CASCADE,
    UNIQUE (driver_id, version)
);
CREATE UNIQUE INDEX route_plans_one_active_idx ON route_plans (driver_id) WHERE status = 'active';

CREATE TABLE proof_attachments (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id     uuid NOT NULL,
    order_id         uuid NOT NULL,
    kind             text NOT NULL CHECK (kind IN ('photo', 'signature', 'confirmation')),
    storage_key      text NOT NULL,
    content_type     text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
    size_bytes       integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
    sha256           text NOT NULL,
    uploaded_by      uuid REFERENCES users(id) ON DELETE SET NULL,
    client_event_id  text NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (order_id, workspace_id) REFERENCES orders (id, workspace_id) ON DELETE CASCADE,
    UNIQUE (workspace_id, client_event_id)
);
CREATE INDEX proof_attachments_order_idx ON proof_attachments (order_id);

-- Transactional outbox and replay log for realtime clients. Rows are written inside the same
-- transaction as the change they describe, under a per-workspace advisory lock, so within one
-- workspace the sequence order equals commit order.
CREATE TABLE workspace_events (
    seq                  bigserial PRIMARY KEY,
    workspace_id         uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    type                 text NOT NULL,
    audience_driver_ids  uuid[] NOT NULL DEFAULT '{}',
    dispatch_only        boolean NOT NULL DEFAULT false,
    payload              jsonb NOT NULL,
    correlation_id       text,
    created_at           timestamptz NOT NULL DEFAULT now(),
    published_at         timestamptz
);
CREATE INDEX workspace_events_unpublished_idx ON workspace_events (seq) WHERE published_at IS NULL;
CREATE INDEX workspace_events_ws_seq_idx ON workspace_events (workspace_id, seq);

CREATE FUNCTION notify_workspace_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('workspace_events', NEW.seq::text);
    RETURN NEW;
END $$;

CREATE TRIGGER workspace_events_notify AFTER INSERT ON workspace_events
    FOR EACH ROW EXECUTE FUNCTION notify_workspace_event();

-- Simulated push notifications, processed by a worker with bounded retries.
CREATE TABLE notifications (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id       uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    recipient_user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_id           uuid,
    kind               text NOT NULL,
    title              text NOT NULL,
    body               text NOT NULL,
    channel            text NOT NULL DEFAULT 'simulated_push',
    status             text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered', 'failed')),
    attempts           integer NOT NULL DEFAULT 0,
    next_attempt_at    timestamptz NOT NULL DEFAULT now(),
    last_error         text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    delivered_at       timestamptz,
    read_at            timestamptz
);
CREATE INDEX notifications_due_idx ON notifications (next_attempt_at) WHERE status = 'queued';
CREATE INDEX notifications_recipient_idx ON notifications (recipient_user_id, created_at DESC);

CREATE TABLE audit_log (
    id              bigserial PRIMARY KEY,
    workspace_id    uuid REFERENCES workspaces(id) ON DELETE CASCADE,
    actor_user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
    actor_role      text,
    action          text NOT NULL,
    entity_type     text NOT NULL,
    entity_id       uuid,
    summary         text NOT NULL DEFAULT '',
    before          jsonb,
    after           jsonb,
    correlation_id  text,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_ws_time_idx ON audit_log (workspace_id, created_at DESC);
CREATE INDEX audit_entity_idx ON audit_log (entity_id, created_at);
