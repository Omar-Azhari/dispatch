// Command dispatch-bench measures a running local Dispatch API: HTTP latency for order creation,
// driver sync and location ingest, and the delay from a committed change to its arrival on
// connected WebSocket clients. It uses the demo accounts, creates real orders in the demo
// workspace (reset with `dispatch-api seed` afterwards) and paces requests below the API rate
// limits. Results describe one machine and one run; they are not a capacity claim.
//
//	go run ./cmd/dispatch-bench -base http://127.0.0.1:8088 -n 200 -sockets 25
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

const demoPassword = "dispatch-demo-2026"

type session struct {
	base   string
	http   *http.Client
	csrf   string
	bearer string
}

func login(base, email, client string) (*session, error) {
	jar, _ := cookiejar.New(nil)
	s := &session{base: base, http: &http.Client{Jar: jar, Timeout: 20 * time.Second}}
	var out struct {
		CSRF  string `json:"csrf_token"`
		Token string `json:"token"`
	}
	if code, err := s.call("POST", "/api/v1/auth/login", map[string]any{"email": email, "password": demoPassword, "client": client}, &out); err != nil || code != 200 {
		return nil, fmt.Errorf("login %s: %d %v", email, code, err)
	}
	s.csrf, s.bearer = out.CSRF, out.Token
	return s, nil
}

func (s *session) call(method, path string, body, out any) (int, error) {
	var r io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, s.base+path, r)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", originFor(s.base))
	if s.csrf != "" {
		req.Header.Set("X-CSRF-Token", s.csrf)
	}
	if s.bearer != "" {
		req.Header.Set("Authorization", "Bearer "+s.bearer)
	}
	res, err := s.http.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if out != nil && len(raw) > 0 {
		_ = json.Unmarshal(raw, out)
	}
	return res.StatusCode, nil
}

func originFor(base string) string {
	// The API's default allowed origins include the API itself on 8088 and the Vite dev server.
	return strings.TrimSuffix(base, "/")
}

type stats struct {
	name string
	d    []time.Duration
	errs int
}

func (s *stats) add(d time.Duration) { s.d = append(s.d, d) }

func (s *stats) line() string {
	if len(s.d) == 0 {
		return fmt.Sprintf("| %s | 0 | | | | | %d |", s.name, s.errs)
	}
	sort.Slice(s.d, func(i, j int) bool { return s.d[i] < s.d[j] })
	q := func(p float64) string {
		i := int(p*float64(len(s.d)-1) + 0.5)
		return fmt.Sprintf("%.1f", float64(s.d[i].Microseconds())/1000)
	}
	return fmt.Sprintf("| %s | %d | %s | %s | %s | %s | %d |", s.name, len(s.d), q(0.5), q(0.95), q(0.99), q(1), s.errs)
}

func main() {
	base := flag.String("base", "http://127.0.0.1:8088", "API base URL (local only)")
	n := flag.Int("n", 200, "orders to create")
	sockets := flag.Int("sockets", 25, "WebSocket clients listening for events")
	rps := flag.Float64("rps", 10, "request pace for order creation (stay under the API limit)")
	out := flag.String("out", "", "write Markdown report here (default stdout)")
	flag.Parse()
	if !strings.Contains(*base, "127.0.0.1") && !strings.Contains(*base, "localhost") {
		fmt.Fprintln(os.Stderr, "refusing to benchmark a non-local host")
		os.Exit(2)
	}

	disp, err := login(*base, "dispatcher@northside.example", "web")
	must(err)
	drv, err := login(*base, "amira@northside.example", "mobile")
	must(err)
	drv.http.Jar = nil

	// WebSocket listeners: record when each order reference first arrives on each socket.
	type arrival struct {
		ref string
		at  time.Time
	}
	arrivals := make(chan arrival, *n**sockets+100)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(*base, "http") + "/api/v1/realtime"
	var ready sync.WaitGroup
	connected := 0
	for i := 0; i < *sockets; i++ {
		h := http.Header{}
		h.Set("Origin", originFor(*base))
		dctx, dcancel := context.WithTimeout(ctx, 5*time.Second)
		conn, _, err := websocket.Dial(dctx, wsURL, &websocket.DialOptions{HTTPClient: disp.http, HTTPHeader: h})
		dcancel()
		if err != nil {
			fmt.Fprintln(os.Stderr, "dial:", err)
			continue
		}
		conn.SetReadLimit(1 << 20)
		connected++
		hello, _ := json.Marshal(map[string]any{"type": "hello", "since": 0})
		_ = conn.Write(ctx, websocket.MessageText, hello)
		ready.Add(1)
		go func() {
			defer conn.CloseNow()
			welcomed := false
			for {
				_, b, err := conn.Read(ctx)
				if err != nil {
					if !welcomed {
						ready.Done()
					}
					return
				}
				var m struct {
					Type string `json:"type"`
					Data struct {
						Reference string `json:"reference"`
					} `json:"data"`
				}
				_ = json.Unmarshal(b, &m)
				if m.Type == "welcome" && !welcomed {
					welcomed = true
					ready.Done()
				}
				if m.Type == "order.created" {
					arrivals <- arrival{m.Data.Reference, time.Now()}
				}
			}
		}()
	}
	ready.Wait()

	create := &stats{name: "POST /orders (create)"}
	fan := &stats{name: "commit to WebSocket delivery (per socket)"}
	sent := map[string]time.Time{}
	var mu sync.Mutex
	interval := time.Duration(float64(time.Second) / *rps)
	now := time.Now().UTC()
	for i := 0; i < *n; i++ {
		body := map[string]any{
			"dropoff":  map[string]any{"label": fmt.Sprintf("Bench stop %d (synthetic)", i), "lat": -37.77 - float64(i%20)*0.001, "lng": 144.97 + float64(i%17)*0.001},
			"window":   map[string]any{"start": now.Add(time.Hour).Format(time.RFC3339), "end": now.Add(4 * time.Hour).Format(time.RFC3339)},
			"priority": "standard", "notes": "dispatch-bench",
		}
		t0 := time.Now()
		var o struct {
			Reference string `json:"reference"`
		}
		code, err := disp.call("POST", "/api/v1/orders", body, &o)
		d := time.Since(t0)
		if err != nil || code != 201 {
			create.errs++
		} else {
			create.add(d)
			mu.Lock()
			sent[o.Reference] = t0.Add(d) // response time ~ commit time
			mu.Unlock()
		}
		time.Sleep(interval - min(interval, d))
	}

	// Driver sync and location ingest, paced under the per-driver limits.
	syncS := &stats{name: "POST /driver/sync (1 event, rejected not_found)"}
	locS := &stats{name: "POST /driver/locations (5 fixes)"}
	for i := 0; i < 100; i++ {
		t0 := time.Now()
		code, err := drv.call("POST", "/api/v1/driver/sync", map[string]any{"device_id": "bench-device-1", "events": []any{map[string]any{
			"client_event_id": "bench_" + strings.ReplaceAll(uuid.NewString(), "-", ""), "order_id": uuid.NewString(), "to_status": "en_route",
			"occurred_at": time.Now().UTC().Format(time.RFC3339Nano)}}}, nil)
		if err != nil || code != 200 {
			syncS.errs++
		} else {
			syncS.add(time.Since(t0))
		}
		var fixes []any
		for k := 0; k < 5; k++ {
			fixes = append(fixes, map[string]any{"event_id": uuid.NewString(), "recorded_at": time.Now().UTC().Add(-time.Duration(5-k) * time.Second).Format(time.RFC3339Nano),
				"lat": -37.78 + float64(i)*0.0001, "lng": 144.96 + float64(k)*0.0001})
		}
		t0 = time.Now()
		code, err = drv.call("POST", "/api/v1/driver/locations", map[string]any{"events": fixes}, nil)
		if err != nil || code != 200 {
			locS.errs++
		} else {
			locS.add(time.Since(t0))
		}
		time.Sleep(300 * time.Millisecond)
	}

	// Collect arrivals that came in during the run.
	deadline := time.After(3 * time.Second)
	received := 0
collect:
	for {
		select {
		case a := <-arrivals:
			mu.Lock()
			t, ok := sent[a.ref]
			mu.Unlock()
			if ok {
				received++
				fan.add(a.at.Sub(t))
			}
		case <-deadline:
			break collect
		}
	}
	expected := len(sent) * connected
	fan.errs = expected - received

	var sb strings.Builder
	fmt.Fprintf(&sb, "# Local API measurement (generated)\n\n")
	fmt.Fprintf(&sb, "Run on %s against %s, %s/%s, %d CPUs, %s. Client and server on the same machine. ", time.Now().Format("2006-01-02 15:04 MST"), *base, runtime.GOOS, runtime.GOARCH, runtime.NumCPU(), runtime.Version())
	fmt.Fprintf(&sb, "%d orders created at about %.0f per second while %d WebSocket clients listened; 100 sync and 100 location requests followed. ", *n, *rps, connected)
	sb.WriteString("These numbers describe this run only. They are not throughput limits or production latency.\n\n")
	sb.WriteString("| Measurement | Samples | p50 ms | p95 ms | p99 ms | max ms | Errors or missing |\n|---|---:|---:|---:|---:|---:|---:|\n")
	for _, s := range []*stats{create, fan, syncS, locS} {
		sb.WriteString(s.line() + "\n")
	}
	fmt.Fprintf(&sb, "\nWebSocket delivery: %d of %d expected order.created events arrived within the collection window. ", received, expected)
	sb.WriteString("Delivery time is measured from the HTTP response (after commit) to receipt, so it includes the outbox relay hop and can be slightly negative-biased by response transfer time.\n")
	if *out != "" {
		must(os.WriteFile(*out, []byte(sb.String()), 0o644))
		fmt.Println("wrote", *out)
	} else {
		fmt.Print(sb.String())
	}
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
