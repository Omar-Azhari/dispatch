package routing

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/Omar-Azhari/dispatch/api/internal/geo"
	_ "time/tzdata"
)

func mustProblem(t *testing.T, name string) (Problem, []int, Matrix) {
	t.Helper()
	f, err := LoadFixture(filepath.Join("testdata", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	p, base, err := f.Problem()
	if err != nil {
		t.Fatal(err)
	}
	m, _, err := DefaultStraightLine.Matrix(context.Background(), p.Points())
	if err != nil {
		t.Fatal(err)
	}
	return p, base, m
}

func TestHaversineMatchesPostGISWithinHalfPercent(t *testing.T) {
	// Reference value from PostGIS 3.7: ST_Distance('POINT(144.96 -37.77)'::geography,
	// 'POINT(144.98 -37.80)'::geography) = 3767.121 m (WGS84 spheroid).
	got := geo.HaversineM(geo.Point{Lat: -37.77, Lng: 144.96}, geo.Point{Lat: -37.80, Lng: 144.98})
	if rel := math.Abs(got-3767.121) / 3767.121; rel > 0.005 {
		t.Fatalf("haversine %.1f m differs from PostGIS by %.2f%%", got, rel*100)
	}
}

func TestEvaluateReportsLatenessInsteadOfDropping(t *testing.T) {
	p, base, m := mustProblem(t, "tight-windows-8")
	s := Evaluate(p, m, base)
	if len(s.Stops) != len(p.Stops) {
		t.Fatalf("evaluate dropped stops: %d of %d", len(s.Stops), len(p.Stops))
	}
	if s.LateCount == 0 {
		t.Fatal("expected the creation-order baseline to be late somewhere")
	}
}

func TestUnreachableWindowIsExplained(t *testing.T) {
	p, _, m := mustProblem(t, "tight-windows-8")
	r := Solve(p, m, DefaultOptions)
	var found *Unassigned
	for i := range r.Unassigned {
		if r.Unassigned[i].Reference == "F2-208" {
			found = &r.Unassigned[i]
		}
	}
	if found == nil {
		t.Fatalf("F2-208 should be unassigned, got %+v", r.Unassigned)
	}
	if found.Code != "window_unreachable" {
		t.Fatalf("code = %s, want window_unreachable", found.Code)
	}
	if !r.Schedule.Feasible() {
		t.Fatalf("proposed schedule must be feasible: late=%d overrun=%v", r.Schedule.LateCount, r.Schedule.ShiftOverrun)
	}
}

func TestShiftEndIsRespected(t *testing.T) {
	p, _, m := mustProblem(t, "short-shift-8")
	r := Solve(p, m, DefaultOptions)
	if r.Schedule.ShiftOverrun {
		t.Fatal("plan overruns the shift")
	}
	if len(r.Unassigned) == 0 {
		t.Fatal("a 105-minute shift cannot fit eight 10-minute stops plus travel; expected unassigned stops")
	}
	if r.Schedule.EndAt.After(p.ShiftEnd) {
		t.Fatalf("ends %s after shift end %s", r.Schedule.EndAt, p.ShiftEnd)
	}
}

func TestSolveIsDeterministic(t *testing.T) {
	p, _, m := mustProblem(t, "mixed-24")
	a := Solve(p, m, DefaultOptions)
	b := Solve(p, m, DefaultOptions)
	ja, _ := json.Marshal(a.Order)
	jb, _ := json.Marshal(b.Order)
	if string(ja) != string(jb) {
		t.Fatalf("non-deterministic order: %s vs %s", ja, jb)
	}
}

func TestTwoOptNeverWorsensAndStaysFeasible(t *testing.T) {
	for _, name := range []string{"inner-north-8", "tight-windows-8", "short-shift-8", "mixed-24"} {
		p, _, m := mustProblem(t, name)
		nn := Solve(p, m, Options{})
		opt := Solve(p, m, DefaultOptions)
		if len(opt.Schedule.Stops) < len(nn.Schedule.Stops) {
			t.Errorf("%s: improved plan serves fewer stops (%d < %d)", name, len(opt.Schedule.Stops), len(nn.Schedule.Stops))
		}
		if len(opt.Schedule.Stops) == len(nn.Schedule.Stops) && opt.Schedule.TotalDistanceM > nn.Schedule.TotalDistanceM+1e-6 {
			t.Errorf("%s: 2-opt made the route longer: %.0f > %.0f", name, opt.Schedule.TotalDistanceM, nn.Schedule.TotalDistanceM)
		}
		if !opt.Schedule.Feasible() {
			t.Errorf("%s: improved plan infeasible", name)
		}
	}
}

func TestHeuristicAgainstExactOnSmallFixtures(t *testing.T) {
	for _, name := range []string{"inner-north-8", "tight-windows-8", "short-shift-8"} {
		p, _, m := mustProblem(t, name)
		h := Solve(p, m, DefaultOptions)
		e, err := Exact(p, m, Options{})
		if err != nil {
			t.Fatal(err)
		}
		if len(h.Schedule.Stops) > len(e.Schedule.Stops) {
			t.Fatalf("%s: heuristic served more stops than the exhaustive optimum; exact search is broken", name)
		}
		if len(h.Schedule.Stops) == len(e.Schedule.Stops) && h.Schedule.TotalDistanceM+1e-6 < e.Schedule.TotalDistanceM {
			t.Fatalf("%s: heuristic shorter than optimum; exact search is broken", name)
		}
		gap := 0.0
		if len(h.Schedule.Stops) == len(e.Schedule.Stops) {
			gap = (h.Schedule.TotalDistanceM - e.Schedule.TotalDistanceM) / e.Schedule.TotalDistanceM * 100
		}
		t.Logf("%s: heuristic %d stops %.2f km, optimum %d stops %.2f km, gap %.1f%%", name,
			len(h.Schedule.Stops), h.Schedule.TotalDistanceM/1000, len(e.Schedule.Stops), e.Schedule.TotalDistanceM/1000, gap)
	}
}

func TestExactRefusesLargeProblems(t *testing.T) {
	p, _, m := mustProblem(t, "mixed-24")
	if _, err := Exact(p, m, Options{}); err == nil {
		t.Fatal("expected size limit error")
	}
}

func TestPinnedStopStaysFirst(t *testing.T) {
	p, _, m := mustProblem(t, "inner-north-8")
	p.PinnedFirst = "F1-108"
	r := Solve(p, m, DefaultOptions)
	if len(r.Schedule.Stops) == 0 || r.Schedule.Stops[0].Reference != "F1-108" {
		t.Fatalf("pinned stop not first: %+v", r.Schedule.Stops)
	}
}

func TestWindowClosedBeforeStart(t *testing.T) {
	start := time.Date(2027, 3, 2, 12, 0, 0, 0, time.UTC)
	p := Problem{Start: geo.Point{Lat: -37.767, Lng: 144.96}, StartAt: start, Stops: []Stop{{
		ID: "a", Reference: "A", Point: geo.Point{Lat: -37.78, Lng: 144.97},
		WindowStart: start.Add(-2 * time.Hour), WindowEnd: start.Add(-time.Hour), Service: 5 * time.Minute,
	}}}
	m, _, _ := DefaultStraightLine.Matrix(context.Background(), p.Points())
	r := Solve(p, m, DefaultOptions)
	if len(r.Unassigned) != 1 || r.Unassigned[0].Code != "window_closed" {
		t.Fatalf("got %+v", r.Unassigned)
	}
}

func TestOSRMFallbackOnTimeout(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(300 * time.Millisecond)
	}))
	defer srv.Close()
	o := OSRM{BaseURL: srv.URL, Timeout: 50 * time.Millisecond, Fallback: DefaultStraightLine}
	_, src, err := o.Matrix(context.Background(), []geo.Point{{Lat: -37.76, Lng: 144.96}, {Lat: -37.78, Lng: 144.98}})
	if err != nil {
		t.Fatal(err)
	}
	if src.Kind != "straight_line_estimate" || src.Fallback == "" {
		t.Fatalf("expected labelled fallback, got %+v", src)
	}
}

func TestOSRMParsesTable(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code":      "Ok",
			"durations": [][]float64{{0, 120}, {130, 0}},
			"distances": [][]float64{{0, 1500}, {1600, 0}},
		})
	}))
	defer srv.Close()
	o := OSRM{BaseURL: srv.URL, Timeout: time.Second, Fallback: DefaultStraightLine}
	m, src, err := o.Matrix(context.Background(), []geo.Point{{Lat: -37.76, Lng: 144.96}, {Lat: -37.78, Lng: 144.98}})
	if err != nil {
		t.Fatal(err)
	}
	if src.Kind != "osrm_road_network" || m.Dist[0][1] != 1500 || m.Dur[1][0] != 130 {
		t.Fatalf("unexpected %+v %+v", src, m)
	}
}
