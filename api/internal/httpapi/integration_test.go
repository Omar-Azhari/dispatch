package httpapi_test

// Integration tests run the real HTTP handlers against PostgreSQL + PostGIS. They need a
// disposable database: set DISPATCH_TEST_DATABASE_URL (the schema is dropped and recreated).
// Without it the tests are skipped, and the skip is reported, never counted as a pass.

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"image"
	"image/png"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/Omar-Azhari/dispatch/api/internal/app"
	"github.com/Omar-Azhari/dispatch/api/internal/config"
	"github.com/Omar-Azhari/dispatch/api/internal/db"
	"github.com/Omar-Azhari/dispatch/api/internal/httpapi"
	"github.com/Omar-Azhari/dispatch/api/internal/realtime"
	"github.com/Omar-Azhari/dispatch/api/internal/seed"
	"github.com/Omar-Azhari/dispatch/api/internal/storage"
)

const password = seed.DemoPassword

type env struct {
	t      *testing.T
	url    string
	origin string
	pool   *pgxpool.Pool
	svc    *app.Service
}

var (
	setupOnce sync.Once
	shared    *pgxpool.Pool
	setupErr  error
)

func newEnv(t *testing.T) *env {
	t.Helper()
	dsn := os.Getenv("DISPATCH_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("DISPATCH_TEST_DATABASE_URL not set; integration test skipped")
	}
	ctx := context.Background()
	setupOnce.Do(func() {
		shared, setupErr = db.Connect(ctx, dsn, 20)
		if setupErr != nil {
			return
		}
		if setupErr = db.ResetSchema(ctx, shared); setupErr != nil {
			return
		}
		_, setupErr = db.Migrate(ctx, shared)
	})
	if setupErr != nil {
		t.Fatalf("test database: %v", setupErr)
	}
	dir := t.TempDir()
	if err := seed.Run(ctx, shared, time.Now(), dir); err != nil {
		t.Fatalf("seed: %v", err)
	}
	cfg := config.Config{
		DemoMode: true, SessionTTL: time.Hour, StorageDir: dir, MaxProofBytes: 256 << 10,
		AllowedOrigins: []string{"http://127.0.0.1:5173"}, OSRMTimeout: time.Second,
		LocationRetention: 24 * time.Hour, EventRetention: 24 * time.Hour,
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	broker := realtime.NewMemoryBroker()
	hub := realtime.NewHub()
	svc := app.New(shared, log, cfg, broker, hub, realtime.NewMemoryPresence(), storage.Local{Root: dir})
	wctx, cancel := context.WithCancel(ctx)
	go hub.Run(wctx, broker, func(error) {})
	go svc.RunOutboxRelay(wctx)
	go svc.Locations().Run(wctx, 50*time.Millisecond)
	api := httpapi.NewServer(svc, hub, cfg, log)
	srv := httptest.NewServer(api.Handler())
	t.Cleanup(func() {
		api.Shutdown()
		srv.Close()
		svc.StopAllSims()
		cancel()
		time.Sleep(50 * time.Millisecond) // let the relay release its leader lock
	})
	return &env{t: t, url: srv.URL, origin: "http://127.0.0.1:5173", pool: shared, svc: svc}
}

// ---- client helpers ----

type client struct {
	e      *env
	http   *http.Client
	csrf   string
	bearer string
	role   string
}

func (e *env) login(email string) *client {
	e.t.Helper()
	jar, _ := cookiejar.New(nil)
	c := &client{e: e, http: &http.Client{Jar: jar, Timeout: 15 * time.Second}}
	var out struct {
		CSRF      string `json:"csrf_token"`
		Principal struct {
			Role string `json:"role"`
		} `json:"principal"`
	}
	c.mustDo("POST", "/api/v1/auth/login", map[string]any{"email": email, "password": password, "client": "web"}, 200, &out)
	c.csrf, c.role = out.CSRF, out.Principal.Role
	return c
}

func (e *env) loginBearer(email string) *client {
	e.t.Helper()
	c := &client{e: e, http: &http.Client{Timeout: 15 * time.Second}}
	var out struct {
		Token string `json:"token"`
	}
	c.mustDo("POST", "/api/v1/auth/login", map[string]any{"email": email, "password": password, "client": "mobile"}, 200, &out)
	if out.Token == "" {
		e.t.Fatal("no bearer token")
	}
	c.bearer = out.Token
	return c
}

func (c *client) do(method, path string, body any, out any) int {
	c.e.t.Helper()
	var r io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, c.e.url+path, r)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", c.e.origin)
	if c.csrf != "" {
		req.Header.Set("X-CSRF-Token", c.csrf)
	}
	if c.bearer != "" {
		req.Header.Set("Authorization", "Bearer "+c.bearer)
	}
	res, err := c.http.Do(req)
	if err != nil {
		c.e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			c.e.t.Fatalf("%s %s: decode %q: %v", method, path, raw, err)
		}
	}
	return res.StatusCode
}

func (c *client) mustDo(method, path string, body any, want int, out any) {
	c.e.t.Helper()
	var raw json.RawMessage
	got := c.do(method, path, body, &raw)
	if got != want {
		c.e.t.Fatalf("%s %s: status %d, want %d: %s", method, path, got, want, raw)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			c.e.t.Fatalf("decode: %v", err)
		}
	}
}

type apiErr struct {
	Error struct {
		Code    string         `json:"code"`
		Details map[string]any `json:"details"`
	} `json:"error"`
}

func (c *client) errCode(method, path string, body any, want int) string {
	c.e.t.Helper()
	var e apiErr
	if got := c.do(method, path, body, &e); got != want {
		c.e.t.Fatalf("%s %s: status %d, want %d (code %q)", method, path, got, want, e.Error.Code)
	}
	return e.Error.Code
}

type order struct {
	ID             string `json:"id"`
	Reference      string `json:"reference"`
	Status         string `json:"status"`
	Version        int    `json:"version"`
	AssignedDriver *struct {
		ID string `json:"id"`
	} `json:"assigned_driver"`
}

func orderID(ref string) string { return seed.ID("order:" + ref) }

func (c *client) order(ref string) order {
	c.e.t.Helper()
	var d struct {
		Order order `json:"order"`
	}
	c.mustDo("GET", "/api/v1/orders/"+orderID(ref), nil, 200, &d)
	return d.Order
}

type syncResp struct {
	Results []struct {
		ClientEventID   string `json:"client_event_id"`
		Outcome         string `json:"outcome"`
		OriginalOutcome string `json:"original_outcome"`
		Noop            bool   `json:"noop"`
		Conflict        *struct {
			ID     string `json:"id"`
			Reason string `json:"reason"`
		} `json:"conflict"`
		Error *struct {
			Code string `json:"code"`
		} `json:"error"`
	} `json:"results"`
	Applied, Duplicates, Conflicts, Rejected, Retry int
}

func (c *client) sync(events ...map[string]any) syncResp {
	c.e.t.Helper()
	var out syncResp
	c.mustDo("POST", "/api/v1/driver/sync", map[string]any{"device_id": "test-device-01", "source": "driver_web", "events": events}, 200, &out)
	return out
}

func intent(id, ref, to string, at time.Time) map[string]any {
	return map[string]any{"client_event_id": id, "order_id": orderID(ref), "to_status": to, "occurred_at": at.UTC().Format(time.RFC3339Nano)}
}

func newID() string { return "evt_" + strings.ReplaceAll(uuid.NewString(), "-", "") }

// ---- tests ----

func TestCrossTenantIsolation(t *testing.T) {
	e := newEnv(t)
	bay := e.login("dispatcher@bayside.example")
	if code := bay.errCode("GET", "/api/v1/orders/"+orderID("NS-1001"), nil, 404); code != "not_found" {
		t.Fatalf("got %q", code)
	}
	var list struct {
		Items []order `json:"items"`
	}
	bay.mustDo("GET", "/api/v1/orders?page_size=100", nil, 200, &list)
	if len(list.Items) == 0 {
		t.Fatal("bayside sees no orders")
	}
	for _, o := range list.Items {
		if !strings.HasPrefix(o.Reference, "BF-") {
			t.Fatalf("bayside sees %s", o.Reference)
		}
	}
	// Writes are just as scoped: assigning a Northside order or driver is a 404.
	bay.errCode("POST", "/api/v1/orders/"+orderID("NS-1004")+"/assign", map[string]any{"driver_id": seed.DriverAmira, "expected_version": 1}, 404)
	bay.errCode("GET", "/api/v1/drivers/"+seed.DriverAmira, nil, 404)
	// A driver from another workspace cannot sync against a Northside order.
	lena := e.loginBearer("lena@bayside.example")
	r := lena.sync(intent(newID(), "NS-1001", "en_route", time.Now()))
	if r.Results[0].Outcome != "rejected" || r.Results[0].Error.Code != "not_found" {
		t.Fatalf("cross-tenant sync: %+v", r.Results[0])
	}
}

func TestRoleAndDriverScope(t *testing.T) {
	e := newEnv(t)
	viewer := e.login("viewer@northside.example")
	viewer.mustDo("GET", "/api/v1/board", nil, 200, nil)
	viewer.errCode("POST", "/api/v1/orders/"+orderID("NS-1004")+"/cancel", map[string]any{"expected_version": 5, "reason": "customer_request"}, 403)

	amira := e.loginBearer("amira@northside.example")
	amira.errCode("GET", "/api/v1/board", nil, 403)
	amira.errCode("GET", "/api/v1/orders/"+orderID("NS-1001"), nil, 403)
	var today struct {
		Orders []order `json:"orders"`
	}
	amira.mustDo("GET", "/api/v1/driver/today", nil, 200, &today)
	for _, o := range today.Orders {
		if o.Reference == "NS-1003" || o.Reference == "NS-1006" {
			t.Fatalf("Amira sees Ben's order %s", o.Reference)
		}
	}
	// Ben's order: indistinguishable from a missing one, no conflict is opened.
	r := amira.sync(intent(newID(), "NS-1003", "arrived", time.Now()))
	if r.Results[0].Outcome != "rejected" || r.Results[0].Error.Code != "not_found" {
		t.Fatalf("foreign order sync: %+v", r.Results[0])
	}
	var n int
	_ = e.pool.QueryRow(context.Background(), `SELECT count(*) FROM sync_conflicts`).Scan(&n)
	if n != 0 {
		t.Fatalf("conflicts opened: %d", n)
	}
	// Dispatcher endpoints refuse a driver even with a valid session.
	amira.errCode("POST", "/api/v1/orders", map[string]any{}, 403)
	// Drivers cannot read proofs of orders that are not theirs.
	amira.errCode("GET", "/api/v1/orders/"+orderID("NS-1003")+"/proofs/"+uuid.NewString(), nil, 404)
}

func TestCSRFAndOrigin(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	tok := d.csrf
	d.csrf = ""
	if code := d.errCode("POST", "/api/v1/orders/"+orderID("NS-1004")+"/cancel", map[string]any{"expected_version": 5, "reason": "customer_request"}, 403); code != "csrf_failed" {
		t.Fatalf("missing token: %q", code)
	}
	d.csrf = tok
	e.origin = "https://evil.example"
	if code := d.errCode("POST", "/api/v1/orders/"+orderID("NS-1004")+"/cancel", map[string]any{"expected_version": 5, "reason": "customer_request"}, 403); code != "csrf_failed" {
		t.Fatalf("foreign origin: %q", code)
	}
}

func TestInvalidCoordinatesAndWindows(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	now := time.Now().UTC()
	win := map[string]any{"start": now.Add(time.Hour).Format(time.RFC3339), "end": now.Add(3 * time.Hour).Format(time.RFC3339)}
	cases := map[string]map[string]any{
		"swapped":  {"label": "x", "lat": 144.96, "lng": -37.81},
		"null":     {"label": "x", "lat": 0, "lng": 0},
		"range":    {"label": "x", "lat": -95, "lng": 144.9},
		"sydney":   {"label": "x", "lat": -33.87, "lng": 151.21},
		"no label": {"label": "", "lat": -37.78, "lng": 144.97},
	}
	for name, place := range cases {
		var e2 apiErr
		if got := d.do("POST", "/api/v1/orders", map[string]any{"dropoff": place, "window": win, "priority": "standard"}, &e2); got != 422 {
			t.Fatalf("%s: status %d", name, got)
		}
	}
	good := map[string]any{"label": "1 Example St (fictional)", "lat": -37.78, "lng": 144.97}
	bad := map[string]map[string]any{
		"reversed":  {"start": now.Add(3 * time.Hour).Format(time.RFC3339), "end": now.Add(time.Hour).Format(time.RFC3339)},
		"too short": {"start": now.Add(time.Hour).Format(time.RFC3339), "end": now.Add(time.Hour + 5*time.Minute).Format(time.RFC3339)},
		"closed":    {"start": now.Add(-3 * time.Hour).Format(time.RFC3339), "end": now.Add(-time.Hour).Format(time.RFC3339)},
	}
	for name, w := range bad {
		var e2 apiErr
		if got := d.do("POST", "/api/v1/orders", map[string]any{"dropoff": good, "window": w, "priority": "standard"}, &e2); got != 422 {
			t.Fatalf("%s: status %d", name, got)
		}
	}
	var o order
	d.mustDo("POST", "/api/v1/orders", map[string]any{"dropoff": good, "window": win, "priority": "standard"}, 201, &o)
	if o.Status != "pending" || o.Version != 1 {
		t.Fatalf("created %+v", o)
	}
}

func TestAssignmentRules(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	o := d.order("NS-1004")
	// Off-duty driver is refused.
	d.mustDo("PATCH", "/api/v1/drivers/"+seed.DriverChloe, map[string]any{"availability": "off_duty"}, 200, nil)
	if code := d.errCode("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverChloe, "expected_version": o.Version}, 409); code != "driver_ineligible" {
		t.Fatalf("off duty: %q", code)
	}
	// Delivered orders cannot be assigned.
	done := d.order("NS-1007")
	if code := d.errCode("POST", "/api/v1/orders/"+done.ID+"/assign", map[string]any{"driver_id": seed.DriverAmira, "expected_version": done.Version}, 409); code != "invalid_state" {
		t.Fatalf("delivered: %q", code)
	}
	// Reassigning an en-route order needs a reason.
	er := d.order("NS-1003")
	if code := d.errCode("POST", "/api/v1/orders/"+er.ID+"/assign", map[string]any{"driver_id": seed.DriverAmira, "expected_version": er.Version}, 422); code != "validation_failed" {
		t.Fatalf("no reason: %q", code)
	}
}

func TestConcurrentAssignment(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	d2 := e.login("dispatcher@northside.example")
	o := d.order("NS-1004")
	drivers := []string{seed.DriverAmira, seed.DriverBen}
	var wg sync.WaitGroup
	codes := make([]int, 12)
	for i := range codes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			c := d
			if i%2 == 1 {
				c = d2
			}
			codes[i] = c.do("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": drivers[i%2], "expected_version": o.Version}, nil)
		}(i)
	}
	wg.Wait()
	wins := 0
	for _, c := range codes {
		switch c {
		case 200:
			wins++
		case 409:
		default:
			t.Fatalf("unexpected status %d in %v", c, codes)
		}
	}
	if wins != 1 {
		t.Fatalf("%d assignments succeeded: %v", wins, codes)
	}
	var open int
	_ = e.pool.QueryRow(context.Background(), `SELECT count(*) FROM assignments WHERE order_id = $1 AND ended_at IS NULL`, o.ID).Scan(&open)
	if open != 1 {
		t.Fatalf("%d open assignments", open)
	}
}

func TestDriverFlowAndDuplicateSync(t *testing.T) {
	e := newEnv(t)
	amira := e.loginBearer("amira@northside.example")
	var startVersion int
	_ = e.pool.QueryRow(context.Background(), `SELECT version FROM orders WHERE id = $1`, orderID("NS-1001")).Scan(&startVersion)
	t0 := time.Now().Add(-2 * time.Minute)
	ids := []string{newID(), newID(), newID()}
	r := amira.sync(
		intent(ids[0], "NS-1001", "en_route", t0),
		intent(ids[1], "NS-1001", "arrived", t0.Add(30*time.Second)),
		intent(ids[2], "NS-1001", "delivered", t0.Add(60*time.Second)),
	)
	if r.Applied != 3 {
		t.Fatalf("first sync: %+v", r)
	}
	// The same queue replayed (lost response, app restart): every event is a duplicate.
	r = amira.sync(
		intent(ids[0], "NS-1001", "en_route", t0),
		intent(ids[1], "NS-1001", "arrived", t0.Add(30*time.Second)),
		intent(ids[2], "NS-1001", "delivered", t0.Add(60*time.Second)),
	)
	if r.Duplicates != 3 || r.Applied != 0 {
		t.Fatalf("replay: %+v", r)
	}
	ctx := context.Background()
	var transitions, version int
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM delivery_events WHERE order_id = $1 AND kind = 'transition' AND driver_id = $2`, orderID("NS-1001"), seed.DriverAmira).Scan(&transitions)
	_ = e.pool.QueryRow(ctx, `SELECT version FROM orders WHERE id = $1`, orderID("NS-1001")).Scan(&version)
	if transitions != 3 {
		t.Fatalf("%d transitions recorded", transitions)
	}
	if version != startVersion+3 {
		t.Fatalf("version %d", version)
	}
	// Skipping a step is a conflict, not a silent overwrite.
	r = amira.sync(intent(newID(), "NS-1002", "delivered", time.Now()))
	if r.Results[0].Outcome != "conflict" || r.Results[0].Conflict.Reason != "invalid_transition" {
		t.Fatalf("skip: %+v", r.Results[0])
	}
	// Concurrent replays of one id apply exactly once.
	id := newID()
	var wg sync.WaitGroup
	outs := make([]string, 6)
	for i := range outs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			var s syncResp
			amira.do("POST", "/api/v1/driver/sync", map[string]any{"device_id": "test-device-01", "events": []any{intent(id, "NS-1002", "en_route", time.Now())}}, &s)
			if len(s.Results) == 1 {
				outs[i] = s.Results[0].Outcome
			}
		}(i)
	}
	wg.Wait()
	applied := 0
	for _, o := range outs {
		if o == "applied" {
			applied++
		} else if o != "duplicate" {
			t.Fatalf("outcome %q in %v", o, outs)
		}
	}
	if applied != 1 {
		t.Fatalf("applied %d times: %v", applied, outs)
	}
}

func TestOfflineActionAfterReassignmentIsConflict(t *testing.T) {
	e := newEnv(t)
	amira := e.loginBearer("amira@northside.example")
	d := e.login("dispatcher@northside.example")
	// Amira starts NS-1002 while online.
	if r := amira.sync(intent(newID(), "NS-1002", "en_route", time.Now().Add(-5*time.Minute))); r.Applied != 1 {
		t.Fatalf("en_route: %+v", r)
	}
	// She goes offline and queues "arrived" then "delivered".
	offlineArrived := intent(newID(), "NS-1002", "arrived", time.Now().Add(-3*time.Minute))
	offlineDelivered := intent(newID(), "NS-1002", "delivered", time.Now().Add(-2*time.Minute))
	// Meanwhile dispatch reassigns the order to Ben.
	o := d.order("NS-1002")
	d.mustDo("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverBen, "expected_version": o.Version, "reason": "Driver unreachable"}, 200, nil)
	// Amira reconnects: both intents become conflicts, the order stays with Ben.
	r := amira.sync(offlineArrived, offlineDelivered)
	if r.Conflicts != 2 || r.Applied != 0 {
		t.Fatalf("reconnect: %+v", r)
	}
	if r.Results[0].Conflict.Reason != "reassigned" {
		t.Fatalf("reason %q", r.Results[0].Conflict.Reason)
	}
	after := d.order("NS-1002")
	if after.Status != "assigned" || after.AssignedDriver == nil || after.AssignedDriver.ID != seed.DriverBen {
		t.Fatalf("order overwritten: %+v", after)
	}
	// Replaying the same queue does not open more conflicts.
	r = amira.sync(offlineArrived, offlineDelivered)
	if r.Duplicates != 2 {
		t.Fatalf("replay: %+v", r)
	}
	var list struct {
		Items []app.Conflict `json:"items"`
	}
	d.mustDo("GET", "/api/v1/conflicts", nil, 200, &list)
	if len(list.Items) != 2 {
		t.Fatalf("%d open conflicts", len(list.Items))
	}
	// Dismiss keeps the server state; resolving twice is refused.
	d.mustDo("POST", "/api/v1/conflicts/"+list.Items[0].ID+"/resolve", map[string]any{"resolution": "dismiss", "note": "Ben has it"}, 200, nil)
	d.errCode("POST", "/api/v1/conflicts/"+list.Items[0].ID+"/resolve", map[string]any{"resolution": "dismiss"}, 409)
	// The audit trail records the conflict.
	var audits int
	_ = e.pool.QueryRow(context.Background(), `SELECT count(*) FROM audit_log WHERE action = 'sync.conflict' AND entity_id = $1`, o.ID).Scan(&audits)
	if audits != 2 {
		t.Fatalf("%d conflict audit rows", audits)
	}
}

func TestLocationOrderingAndDuplicates(t *testing.T) {
	e := newEnv(t)
	ben := e.loginBearer("ben@northside.example")
	t2 := time.Now().Add(-10 * time.Second).UTC()
	t1 := t2.Add(-20 * time.Second)
	newer := map[string]any{"event_id": uuid.NewString(), "recorded_at": t2.Format(time.RFC3339Nano), "lat": -37.7800, "lng": 144.9700}
	older := map[string]any{"event_id": uuid.NewString(), "recorded_at": t1.Format(time.RFC3339Nano), "lat": -37.7900, "lng": 144.9800}
	var res app.LocationResult
	ben.mustDo("POST", "/api/v1/driver/locations", map[string]any{"events": []any{newer}}, 200, &res)
	if res.Accepted != 1 || !res.ProjectionUpdated {
		t.Fatalf("newer: %+v", res)
	}
	ben.mustDo("POST", "/api/v1/driver/locations", map[string]any{"events": []any{older, newer}}, 200, &res)
	if res.Accepted != 1 || res.Duplicates != 1 || res.ProjectionUpdated {
		t.Fatalf("older+dup: %+v", res)
	}
	var lat float64
	var at time.Time
	_ = e.pool.QueryRow(context.Background(), `SELECT ST_Y(point::geometry), recorded_at FROM driver_positions WHERE driver_id = $1`, seed.DriverBen).Scan(&lat, &at)
	if lat > -37.7799 || lat < -37.7801 || !at.Equal(t2.Truncate(time.Microsecond)) {
		t.Fatalf("projection moved backwards: %v %v", lat, at)
	}
	// Invalid fixes are rejected individually.
	bad := map[string]any{"event_id": uuid.NewString(), "recorded_at": time.Now().UTC().Format(time.RFC3339Nano), "lat": 144.97, "lng": -37.78}
	ben.mustDo("POST", "/api/v1/driver/locations", map[string]any{"events": []any{bad}}, 200, &res)
	if len(res.Rejected) != 1 {
		t.Fatalf("bad fix: %+v", res)
	}
	// Chloe has no active shift: location is refused.
	chloe := e.loginBearer("chloe@northside.example")
	chloe.errCode("POST", "/api/v1/driver/locations", map[string]any{"events": []any{newer}}, 409)
}

func wsURL(e *env) string { return "ws" + strings.TrimPrefix(e.url, "http") + "/api/v1/realtime" }

type wsMsg struct {
	Type     string          `json:"type"`
	Seq      int64           `json:"seq"`
	Resume   string          `json:"resume"`
	HeadSeq  int64           `json:"head_seq"`
	Data     json.RawMessage `json:"data"`
	Replayed int             `json:"replayed"`
}

func dialWS(t *testing.T, e *env, c *client, since int64) (*websocket.Conn, wsMsg) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	h := http.Header{}
	h.Set("Origin", e.origin)
	if c.bearer != "" {
		h.Set("Authorization", "Bearer "+c.bearer)
	}
	conn, _, err := websocket.Dial(ctx, wsURL(e), &websocket.DialOptions{HTTPClient: c.http, HTTPHeader: h})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	hello, _ := json.Marshal(map[string]any{"type": "hello", "since": since})
	if err := conn.Write(ctx, websocket.MessageText, hello); err != nil {
		t.Fatal(err)
	}
	return conn, readType(t, conn, "welcome")
}

func readType(t *testing.T, conn *websocket.Conn, typ string) wsMsg {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, b, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("waiting for %s: %v", typ, err)
		}
		var m wsMsg
		_ = json.Unmarshal(b, &m)
		if m.Type == typ {
			return m
		}
	}
}

func TestRealtimeAuthAndScope(t *testing.T) {
	e := newEnv(t)
	// No session: the upgrade is refused before any socket exists.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, res, err := websocket.Dial(ctx, wsURL(e), nil)
	if err == nil || res == nil || res.StatusCode != 401 {
		t.Fatalf("anonymous dial: err=%v res=%v", err, res)
	}
	// Cookie session from a foreign origin is refused (cross-site WebSocket hijacking).
	d := e.login("dispatcher@northside.example")
	h := http.Header{}
	h.Set("Origin", "https://evil.example")
	_, res, err = websocket.Dial(ctx, wsURL(e), &websocket.DialOptions{HTTPClient: d.http, HTTPHeader: h})
	if err == nil || res == nil || res.StatusCode != 403 {
		t.Fatalf("foreign origin: err=%v status=%v", err, res)
	}

	// Dispatcher sees everything; Ben sees only events addressed to him.
	dc, w := dialWS(t, e, d, 0)
	defer dc.CloseNow()
	if w.Resume == "" {
		t.Fatalf("welcome: %+v", w)
	}
	ben := e.loginBearer("ben@northside.example")
	bc, _ := dialWS(t, e, ben, w.HeadSeq)
	defer bc.CloseNow()
	bay := e.login("dispatcher@bayside.example")
	yc, _ := dialWS(t, e, bay, 0)
	defer yc.CloseNow()

	o := d.order("NS-1005")
	d.mustDo("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverAmira, "expected_version": o.Version}, 200, nil)
	m := readType(t, dc, "order.updated")
	if !strings.Contains(string(m.Data), "NS-1005") {
		t.Fatalf("dispatcher event: %s", m.Data)
	}
	// Ben must not receive Amira's assignment; Bayside must not receive anything from Northside.
	// Then assign to Ben: he receives that one.
	o = d.order("NS-1004")
	d.mustDo("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverBen, "expected_version": o.Version}, 200, nil)
	bm := readType(t, bc, "order.updated")
	if !strings.Contains(string(bm.Data), "NS-1004") {
		t.Fatalf("ben got %s", bm.Data)
	}
	// Bayside resumed from 0, so it may replay its own seed events; nothing from Northside.
	rctx, rcancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer rcancel()
	for {
		_, b, err := yc.Read(rctx)
		if err != nil {
			break
		}
		if strings.Contains(string(b), "NS-10") || strings.Contains(string(b), seed.WorkspaceNorthside) {
			t.Fatalf("bayside received a Northside event: %s", b)
		}
	}
}

func TestRealtimeReplayAfterDisconnect(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	conn, w := dialWS(t, e, d, 0)
	head := w.HeadSeq
	conn.Close(websocket.StatusNormalClosure, "")

	// Two changes while disconnected.
	for _, ref := range []string{"NS-1004", "NS-1005"} {
		o := d.order(ref)
		d.mustDo("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverBen, "expected_version": o.Version}, 200, nil)
	}
	// Wait for the relay to publish them (it is what assigns seq numbers to the stream).
	time.Sleep(300 * time.Millisecond)
	conn, w = dialWS(t, e, d, head)
	defer conn.CloseNow()
	if w.Resume != "replayed" {
		t.Fatalf("resume %q", w.Resume)
	}
	seen := map[string]bool{}
	last := head
	for len(seen) < 2 {
		m := readType(t, conn, "order.updated")
		if m.Seq <= last {
			t.Fatalf("seq went backwards: %d after %d", m.Seq, last)
		}
		last = m.Seq
		var o order
		_ = json.Unmarshal(m.Data, &o)
		seen[o.Reference] = true
	}
	// A cursor from the future (e.g. after a database reset) forces a fresh snapshot.
	c2, w2 := dialWS(t, e, d, last+1000)
	defer c2.CloseNow()
	if w2.Resume != "resync_required" {
		t.Fatalf("future cursor: %q", w2.Resume)
	}
}

func TestRouteProposalExplainsInfeasibleWindow(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	var p app.RouteProposal
	d.mustDo("POST", "/api/v1/drivers/"+seed.DriverAmira+"/routes/propose", nil, 200, &p)
	found := false
	for _, u := range p.Proposed.Unassigned {
		if u.Reference == "NS-1008" {
			found = true
			if u.Code != "window_unreachable" && u.Code != "window_closed" {
				t.Fatalf("code %q", u.Code)
			}
		}
	}
	if !found {
		t.Fatalf("NS-1008 not reported infeasible: %+v", p.Proposed.Unassigned)
	}
	if p.Assumptions.Source.Kind != "straight_line_estimate" {
		t.Fatalf("source %q", p.Assumptions.Source.Kind)
	}
	if !strings.Contains(p.Assumptions.Optimality, "Not guaranteed optimal") {
		t.Fatalf("optimality claim: %q", p.Assumptions.Optimality)
	}
}

func TestProofUploadLimits(t *testing.T) {
	e := newEnv(t)
	amira := e.loginBearer("amira@northside.example")
	amira.sync(intent(newID(), "NS-1001", "en_route", time.Now().Add(-time.Minute)), intent(newID(), "NS-1001", "arrived", time.Now()))
	// A real 4×4 PNG with a text chunk that names a place, as a phone app might write.
	var enc bytes.Buffer
	_ = png.Encode(&enc, image.NewRGBA(image.Rect(0, 0, 4, 4)))
	text := []byte("Location\x00Fitzroy North")
	chunk := binary.BigEndian.AppendUint32(nil, uint32(len(text)))
	chunk = append(append(chunk, "tEXt"...), text...)
	chunk = binary.BigEndian.AppendUint32(chunk, crc32.ChecksumIEEE(chunk[4:]))
	raw := enc.Bytes()
	img := append(append(append([]byte{}, raw[:33]...), chunk...), raw[33:]...)
	upload := func(c *client, ref string, data []byte, id string) int {
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		_ = mw.WriteField("kind", "photo")
		_ = mw.WriteField("client_event_id", id)
		fw, _ := mw.CreateFormFile("file", "proof.png")
		_, _ = fw.Write(data)
		_ = mw.Close()
		req, _ := http.NewRequest("POST", e.url+"/api/v1/driver/orders/"+orderID(ref)+"/proofs", &buf)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		req.Header.Set("Authorization", "Bearer "+c.bearer)
		res, err := c.http.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	id := newID()
	if got := upload(amira, "NS-1001", append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 64)...), newID()); got != 415 {
		t.Fatalf("truncated png: %d", got)
	}
	if got := upload(amira, "NS-1001", img, id); got != 201 {
		t.Fatalf("upload: %d", got)
	}
	if got := upload(amira, "NS-1001", img, id); got != 200 {
		t.Fatalf("idempotent re-upload: %d", got)
	}
	if got := upload(amira, "NS-1001", []byte("<svg onload=alert(1)></svg>"), newID()); got != 415 {
		t.Fatalf("svg: %d", got)
	}
	if got := upload(amira, "NS-1001", append(img, make([]byte, 300<<10)...), newID()); got != 413 {
		t.Fatalf("too large: %d", got)
	}
	ben := e.loginBearer("ben@northside.example")
	if got := upload(ben, "NS-1001", img, newID()); got != 404 {
		t.Fatalf("other driver's order: %d", got)
	}
	// Dispatcher can read it; another workspace cannot.
	d := e.login("dispatcher@northside.example")
	var detail struct {
		Proofs []struct {
			ID string `json:"id"`
		} `json:"proofs"`
	}
	d.mustDo("GET", "/api/v1/orders/"+orderID("NS-1001"), nil, 200, &detail)
	if len(detail.Proofs) != 1 {
		t.Fatalf("%d proofs", len(detail.Proofs))
	}
	path := fmt.Sprintf("/api/v1/orders/%s/proofs/%s", orderID("NS-1001"), detail.Proofs[0].ID)
	req, _ := http.NewRequest("GET", e.url+path, nil)
	res, err := d.http.Do(req)
	if err != nil || res.StatusCode != 200 || res.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("dispatcher read: %v %v", err, res)
	}
	stored, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if bytes.Contains(stored, []byte("Fitzroy")) {
		t.Fatal("stored proof still has its text metadata")
	}
	if _, err := png.Decode(bytes.NewReader(stored)); err != nil {
		t.Fatalf("stored proof does not decode: %v", err)
	}
	bay := e.login("dispatcher@bayside.example")
	bay.errCode("GET", path, nil, 404)
}

func TestReportCountsDeliveries(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	today := time.Now().In(mustLoc(t)).Format("2006-01-02")
	var before app.Report
	d.mustDo("GET", "/api/v1/reports/summary?from="+today+"&to="+today, nil, 200, &before)
	amira := e.loginBearer("amira@northside.example")
	r := amira.sync(intent(newID(), "NS-1001", "en_route", time.Now().Add(-2*time.Minute)),
		intent(newID(), "NS-1001", "arrived", time.Now().Add(-time.Minute)),
		intent(newID(), "NS-1001", "delivered", time.Now()))
	if r.Applied != 3 {
		t.Fatalf("sync: %+v", r)
	}
	var after app.Report
	d.mustDo("GET", "/api/v1/reports/summary?from="+today+"&to="+today, nil, 200, &after)
	if after.Totals.Delivered != before.Totals.Delivered+1 {
		t.Fatalf("delivered %d -> %d", before.Totals.Delivered, after.Totals.Delivered)
	}
}

func mustLoc(t *testing.T) *time.Location {
	loc, err := time.LoadLocation("Australia/Melbourne")
	if err != nil {
		t.Fatal(err)
	}
	return loc
}

func TestSimulatorStartStopAndBounds(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	viewer := e.login("viewer@northside.example")
	viewer.errCode("POST", "/api/v1/simulator/start", map[string]any{}, 403)
	d.errCode("POST", "/api/v1/simulator/start", map[string]any{"interval_ms": 50}, 422)
	d.errCode("POST", "/api/v1/simulator/start", map[string]any{"speed_multiplier": 500}, 422)
	var st app.SimStatus
	d.mustDo("POST", "/api/v1/simulator/start", map[string]any{"speed_multiplier": 10, "interval_ms": 1000, "chaos": true, "duration_min": 1}, 200, &st)
	if !st.Running {
		t.Fatalf("not running: %+v", st)
	}
	conn, _ := dialWS(t, e, d, 0)
	defer conn.CloseNow()
	readType(t, conn, "driver.locations")
	time.Sleep(2500 * time.Millisecond)
	d.mustDo("GET", "/api/v1/simulator", nil, 200, &st)
	if st.Sent == 0 || st.Accepted == 0 {
		t.Fatalf("simulator idle: %+v", st)
	}
	d.mustDo("POST", "/api/v1/simulator/stop", nil, 200, &st)
	if st.Running {
		t.Fatal("still running after stop")
	}
	var n1, n2 int
	ctx := context.Background()
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM driver_location_events`).Scan(&n1)
	time.Sleep(1500 * time.Millisecond)
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM driver_location_events`).Scan(&n2)
	if n2 != n1 {
		t.Fatalf("events still arriving after stop: %d -> %d", n1, n2)
	}
	// Chaos duplicates never create a second row for one event id.
	var dups int
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM (SELECT driver_id, event_id FROM driver_location_events GROUP BY 1, 2 HAVING count(*) > 1) x`).Scan(&dups)
	if dups != 0 {
		t.Fatalf("%d duplicated event ids stored", dups)
	}
}

func TestConflictApplyDriverAction(t *testing.T) {
	e := newEnv(t)
	amira := e.loginBearer("amira@northside.example")
	d := e.login("dispatcher@northside.example")
	amira.sync(intent(newID(), "NS-1002", "en_route", time.Now().Add(-6*time.Minute)))
	arrived := intent(newID(), "NS-1002", "arrived", time.Now().Add(-5*time.Minute))
	delivered := intent(newID(), "NS-1002", "delivered", time.Now().Add(-4*time.Minute))
	o := d.order("NS-1002")
	d.mustDo("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverBen, "expected_version": o.Version, "reason": "Rebalancing"}, 200, nil)
	r := amira.sync(arrived, delivered)
	if r.Conflicts != 2 {
		t.Fatalf("sync: %+v", r)
	}
	cid := r.Results[1].Conflict.ID
	var ack app.Conflict
	amira.mustDo("POST", "/api/v1/driver/conflicts/"+cid+"/ack", map[string]any{"note": "Handed to recipient at the door"}, 200, &ack)
	var c app.Conflict
	d.mustDo("POST", "/api/v1/conflicts/"+cid+"/resolve", map[string]any{"resolution": "apply_driver_action", "note": "Confirmed by phone"}, 200, &c)
	after := d.order("NS-1002")
	if after.Status != "delivered" || after.AssignedDriver == nil || after.AssignedDriver.ID != seed.DriverAmira {
		t.Fatalf("after apply: %+v", after)
	}
	var at time.Time
	_ = e.pool.QueryRow(context.Background(), `SELECT delivered_at FROM orders WHERE id = $1`, o.ID).Scan(&at)
	want, _ := time.Parse(time.RFC3339Nano, delivered["occurred_at"].(string))
	if at.Sub(want).Abs() > time.Millisecond {
		t.Fatalf("delivered_at %v, want driver's time %v", at, want)
	}
}

func TestOfflineActionOnCancelledOrder(t *testing.T) {
	e := newEnv(t)
	amira := e.loginBearer("amira@northside.example")
	d := e.login("dispatcher@northside.example")
	queued := intent(newID(), "NS-1001", "en_route", time.Now().Add(-time.Minute))
	o := d.order("NS-1001")
	d.mustDo("POST", "/api/v1/orders/"+o.ID+"/cancel", map[string]any{"expected_version": o.Version, "reason": "customer_request"}, 200, nil)
	r := amira.sync(queued)
	if r.Conflicts != 1 || r.Results[0].Conflict.Reason != "cancelled" {
		t.Fatalf("cancelled: %+v", r.Results[0])
	}
	if d.order("NS-1001").Status != "cancelled" {
		t.Fatal("cancelled order was changed by an offline action")
	}
}

func TestLoginFailuresAreUniform(t *testing.T) {
	e := newEnv(t)
	c := &client{e: e, http: &http.Client{Timeout: 10 * time.Second}}
	var a, b apiErr
	s1 := c.do("POST", "/api/v1/auth/login", map[string]any{"email": "dispatcher@northside.example", "password": "wrong-password-123"}, &a)
	s2 := c.do("POST", "/api/v1/auth/login", map[string]any{"email": "nobody@northside.example", "password": "wrong-password-123"}, &b)
	if s1 != 401 || s2 != 401 || a.Error.Code != b.Error.Code {
		t.Fatalf("login errors differ: %d %q / %d %q", s1, a.Error.Code, s2, b.Error.Code)
	}
	// Logout revokes the session server-side.
	d := e.login("dispatcher@northside.example")
	d.mustDo("POST", "/api/v1/auth/logout", nil, 204, nil)
	d.errCode("GET", "/api/v1/me", nil, 401)
}

// A retried event (no active shift) must hold back later events for the same order; judging them
// against the unchanged state would store a permanent invalid_transition conflict.
func TestRetryBlocksLaterEventsForSameOrder(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	o := d.order("NS-1004")
	d.mustDo("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverChloe, "expected_version": o.Version}, 200, nil)
	chloe := e.loginBearer("chloe@northside.example") // planned shift, not started
	enRoute := intent(newID(), "NS-1004", "en_route", time.Now().Add(-2*time.Minute))
	arrived := intent(newID(), "NS-1004", "arrived", time.Now().Add(-time.Minute))
	r := chloe.sync(enRoute, arrived)
	if r.Results[0].Outcome != "retry" || r.Results[1].Outcome != "retry" || r.Conflicts != 0 {
		t.Fatalf("without shift: %+v", r)
	}
	if r.Results[1].Error == nil || r.Results[1].Error.Code != "blocked_by_earlier_event" {
		t.Fatalf("second event: %+v", r.Results[1])
	}
	chloe.mustDo("POST", "/api/v1/driver/shift/start", map[string]any{"location_mode": "simulated", "consent": true}, 200, nil)
	r = chloe.sync(enRoute, arrived)
	if r.Applied != 2 {
		t.Fatalf("after shift start: %+v", r)
	}
	// A replay reports what happened the first time.
	r = chloe.sync(arrived)
	if r.Results[0].Outcome != "duplicate" || r.Results[0].OriginalOutcome != "applied" {
		t.Fatalf("replay: %+v", r.Results[0])
	}
}

// Order events reach drivers in a reduced form: after a reassignment the previous driver learns
// only that the order is no longer theirs, not who took it over.
func TestDriverEventsDoNotRevealOtherDrivers(t *testing.T) {
	e := newEnv(t)
	d := e.login("dispatcher@northside.example")
	amira := e.loginBearer("amira@northside.example")
	_, w := dialWS(t, e, d, 0)
	ac, _ := dialWS(t, e, amira, w.HeadSeq)
	defer ac.CloseNow()
	o := d.order("NS-1001")
	d.mustDo("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverBen, "expected_version": o.Version, "reason": "Rebalance"}, 200, nil)
	m := readType(t, ac, "order.updated")
	var data map[string]any
	if err := json.Unmarshal(m.Data, &data); err != nil {
		t.Fatal(err)
	}
	if data["assigned_to_you"] != false || data["reference"] != "NS-1001" {
		t.Fatalf("driver payload: %s", m.Data)
	}
	for _, k := range []string{"assigned_driver", "dropoff", "notes", "recipient_placeholder"} {
		if _, ok := data[k]; ok {
			t.Fatalf("driver payload has %q: %s", k, m.Data)
		}
	}
	if strings.Contains(string(m.Data), "Ben") {
		t.Fatalf("driver payload names the new driver: %s", m.Data)
	}
	// The same event replayed after a reconnect is reduced too.
	ac2, w2 := dialWS(t, e, amira, w.HeadSeq)
	defer ac2.CloseNow()
	if w2.Resume != "replayed" {
		t.Fatalf("resume %q", w2.Resume)
	}
	if m2 := readType(t, ac2, "order.updated"); strings.Contains(string(m2.Data), "assigned_driver") {
		t.Fatalf("replayed payload: %s", m2.Data)
	}
}

// Retention records how far it pruned each workspace. A cursor older than that must resync; a
// cursor after it replays, even though sequence numbers are shared between workspaces.
func TestReplayRespectsRetentionWatermark(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	d := e.login("dispatcher@northside.example")
	_, w := dialWS(t, e, d, 0)
	base := w.HeadSeq
	// Interleave events from both workspaces.
	bay := e.login("dispatcher@bayside.example")
	var bayOrders struct {
		Items []order `json:"items"`
	}
	bay.mustDo("GET", "/api/v1/orders?status=pending", nil, 200, &bayOrders)
	for i, ref := range []string{"NS-1004", "NS-1005"} {
		o := d.order(ref)
		d.mustDo("POST", "/api/v1/orders/"+o.ID+"/assign", map[string]any{"driver_id": seed.DriverBen, "expected_version": o.Version}, 200, nil)
		if i < len(bayOrders.Items) {
			b := bayOrders.Items[i]
			bay.mustDo("PATCH", "/api/v1/orders/"+b.ID, map[string]any{"notes": "edited", "expected_version": b.Version}, 200, nil)
		}
	}
	time.Sleep(300 * time.Millisecond)
	// Make the first Northside event old enough to prune, then run retention.
	var first int64
	if err := e.pool.QueryRow(ctx, `SELECT min(seq) FROM workspace_events WHERE workspace_id = $1 AND seq > $2`, seed.WorkspaceNorthside, base).Scan(&first); err != nil {
		t.Fatal(err)
	}
	if _, err := e.pool.Exec(ctx, `UPDATE workspace_events SET created_at = now() - interval '30 days' WHERE seq <= $1 AND workspace_id = $2`, first, seed.WorkspaceNorthside); err != nil {
		t.Fatal(err)
	}
	e.svc.RetentionOnce(ctx)
	var mark int64
	if err := e.pool.QueryRow(ctx, `SELECT pruned_through FROM workspace_event_watermarks WHERE workspace_id = $1`, seed.WorkspaceNorthside).Scan(&mark); err != nil {
		t.Fatalf("watermark: %v", err)
	}
	if mark != first {
		t.Fatalf("watermark %d, want %d", mark, first)
	}
	c1, w1 := dialWS(t, e, d, base)
	defer c1.CloseNow()
	if w1.Resume != "resync_required" {
		t.Fatalf("cursor before watermark: %q", w1.Resume)
	}
	var remaining int
	if err := e.pool.QueryRow(ctx, `SELECT count(*) FROM workspace_events WHERE workspace_id = $1 AND seq > $2`, seed.WorkspaceNorthside, first).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	c2, w2 := dialWS(t, e, d, first)
	defer c2.CloseNow()
	if w2.Resume != "replayed" || w2.Replayed != remaining || remaining == 0 {
		t.Fatalf("cursor at watermark: %q replayed=%d want %d", w2.Resume, w2.Replayed, remaining)
	}
}

// Edge cases found while writing the OpenAPI description.
func TestRequeueLimitAndReportRangeAndUploadErrors(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	d := e.login("dispatcher@northside.example")
	// An order at the attempt limit cannot be requeued: a clean 409, not a database error.
	if _, err := e.pool.Exec(ctx, `UPDATE orders SET status = 'failed', attempt = 10, assigned_driver_id = NULL, failure_reason = 'no_access', failed_at = now() WHERE id = $1`, orderID("NS-1004")); err != nil {
		t.Fatal(err)
	}
	o := d.order("NS-1004")
	if code := d.errCode("POST", "/api/v1/orders/"+o.ID+"/requeue", map[string]any{"expected_version": o.Version}, 409); code != "too_many_attempts" {
		t.Fatalf("requeue at limit: %s", code)
	}
	// 92 calendar days across the April DST change are accepted; 93 are not.
	d.mustDo("GET", "/api/v1/reports/summary?from=2026-03-01&to=2026-06-01", nil, 200, nil)
	d.errCode("GET", "/api/v1/reports/summary?from=2026-03-01&to=2026-06-02", nil, 422)
	// A proof upload that is not multipart is a bad request, not "too large".
	amira := e.loginBearer("amira@northside.example")
	req, _ := http.NewRequest("POST", e.url+"/api/v1/driver/orders/"+orderID("NS-1001")+"/proofs", strings.NewReader(`{"file":"x"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+amira.bearer)
	res, err := amira.http.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 400 {
		t.Fatalf("non-multipart upload: %d", res.StatusCode)
	}
}
