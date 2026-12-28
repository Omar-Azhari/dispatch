// Package routing builds single-driver stop sequences with time windows.
//
// The planner is a deterministic heuristic, not an exact solver:
//
//  1. pre-check every stop on its own (window already closed, unreachable even directly, past shift end);
//  2. nearest-neighbour construction, where "nearest" means the earliest possible service start
//     (travel plus any wait for the window to open), ties broken by distance then input order;
//  3. 2-opt improvement that only accepts reversals keeping every window and the shift end;
//  4. cheapest feasible insertion for stops the construction could not fit, then 2-opt again.
//
// Routes are open (they end at the last stop). Distances and durations come from an Estimator;
// the default one is a straight-line estimate and is labelled as such everywhere it is shown.
package routing

import (
	"fmt"
	"sort"
	"time"

	"github.com/Omar-Azhari/dispatch/api/internal/geo"
)

type Stop struct {
	ID          string        `json:"id"`
	Reference   string        `json:"reference"`
	Label       string        `json:"label"`
	Point       geo.Point     `json:"point"`
	WindowStart time.Time     `json:"window_start"`
	WindowEnd   time.Time     `json:"window_end"`
	Service     time.Duration `json:"-"`
}

type Problem struct {
	Start       geo.Point
	StartLabel  string
	StartAt     time.Time
	ShiftEnd    time.Time // zero means no shift limit
	Stops       []Stop
	PinnedFirst string // ID of a stop the driver is already travelling to; it always stays first
	Location    *time.Location
}

// Matrix holds pairwise distances (metres) and durations (seconds). Node 0 is the start
// position; node i+1 is Problem.Stops[i].
type Matrix struct {
	Dist [][]float64
	Dur  [][]float64
}

type ScheduledStop struct {
	StopID         string    `json:"stop_id"`
	Reference      string    `json:"reference"`
	Label          string    `json:"label"`
	Lat            float64   `json:"lat"`
	Lng            float64   `json:"lng"`
	Sequence       int       `json:"sequence"`
	LegDistanceM   float64   `json:"leg_distance_m"`
	LegDurationS   float64   `json:"leg_duration_s"`
	ArriveAt       time.Time `json:"arrive_at"`
	ServiceStartAt time.Time `json:"service_start_at"`
	DepartAt       time.Time `json:"depart_at"`
	WaitS          float64   `json:"wait_s"`
	WindowStart    time.Time `json:"window_start"`
	WindowEnd      time.Time `json:"window_end"`
	Late           bool      `json:"late"`
	LateByS        float64   `json:"late_by_s"`
	PastShiftEnd   bool      `json:"past_shift_end"`
}

type Schedule struct {
	Stops          []ScheduledStop `json:"stops"`
	TotalDistanceM float64         `json:"total_distance_m"`
	TotalDurationS float64         `json:"total_duration_s"`
	EndAt          time.Time       `json:"end_at"`
	LateCount      int             `json:"late_count"`
	ShiftOverrun   bool            `json:"shift_overrun"`
}

func (s Schedule) Feasible() bool { return s.LateCount == 0 && !s.ShiftOverrun }

type Unassigned struct {
	StopID    string `json:"stop_id"`
	Reference string `json:"reference"`
	Code      string `json:"code"`
	Reason    string `json:"reason"`
}

type Result struct {
	Algorithm  string       `json:"algorithm"`
	Order      []int        `json:"-"`
	Schedule   Schedule     `json:"schedule"`
	Unassigned []Unassigned `json:"unassigned"`
	Steps      []string     `json:"steps"`
}

type Options struct {
	TwoOpt       bool
	Repair       bool
	MaxPasses    int // bound on 2-opt passes; 0 means 200
	MaxExactSize int // Exact refuses larger problems; 0 means 8
}

var DefaultOptions = Options{TwoOpt: true, Repair: true, MaxPasses: 200}

// Evaluate computes the schedule for stops visited in the given order. It never drops a stop:
// late arrivals and shift overruns are reported on the schedule instead.
func Evaluate(p Problem, m Matrix, order []int) Schedule {
	var s Schedule
	t := p.StartAt
	prev := 0
	for seq, idx := range order {
		st := p.Stops[idx]
		node := idx + 1
		legD, legT := m.Dist[prev][node], m.Dur[prev][node]
		arrive := t.Add(secs(legT))
		start := arrive
		if start.Before(st.WindowStart) {
			start = st.WindowStart
		}
		depart := start.Add(st.Service)
		ss := ScheduledStop{
			StopID: st.ID, Reference: st.Reference, Label: st.Label, Lat: st.Point.Lat, Lng: st.Point.Lng,
			Sequence: seq + 1, LegDistanceM: legD, LegDurationS: legT,
			ArriveAt: arrive, ServiceStartAt: start, DepartAt: depart,
			WaitS:       start.Sub(arrive).Seconds(),
			WindowStart: st.WindowStart, WindowEnd: st.WindowEnd,
		}
		if start.After(st.WindowEnd) {
			ss.Late = true
			ss.LateByS = start.Sub(st.WindowEnd).Seconds()
			s.LateCount++
		}
		if !p.ShiftEnd.IsZero() && depart.After(p.ShiftEnd) {
			ss.PastShiftEnd = true
			s.ShiftOverrun = true
		}
		s.Stops = append(s.Stops, ss)
		s.TotalDistanceM += legD
		t = depart
		prev = node
	}
	s.EndAt = t
	s.TotalDurationS = t.Sub(p.StartAt).Seconds()
	return s
}

// Solve runs the heuristic pipeline described in the package comment.
func Solve(p Problem, m Matrix, opt Options) Result {
	if opt.MaxPasses == 0 {
		opt.MaxPasses = 200
	}
	res := Result{Algorithm: "nearest_neighbour"}
	if opt.TwoOpt {
		res.Algorithm += "+2opt"
	}
	if opt.Repair {
		res.Algorithm += "+insertion_repair"
	}

	pinned := -1
	candidates := make([]int, 0, len(p.Stops))
	for i, st := range p.Stops {
		if st.ID == p.PinnedFirst && p.PinnedFirst != "" {
			pinned = i
			continue
		}
		if u, bad := precheck(p, m, i); bad {
			res.Unassigned = append(res.Unassigned, u)
			continue
		}
		candidates = append(candidates, i)
	}

	order := nearestNeighbour(p, m, pinned, candidates)
	left := minus(candidates, order)
	sched := Evaluate(p, m, order)
	res.Steps = append(res.Steps, fmt.Sprintf("Nearest neighbour placed %d of %d stops, %.1f km estimated.", len(order), len(p.Stops), sched.TotalDistanceM/1000))

	fixed := 0
	if pinned >= 0 {
		fixed = 1
	}
	if opt.TwoOpt && len(order)-fixed >= 2 {
		var n int
		before := sched.TotalDistanceM
		order, n = twoOpt(p, m, order, fixed, opt.MaxPasses)
		sched = Evaluate(p, m, order)
		res.Steps = append(res.Steps, fmt.Sprintf("2-opt applied %d improving reversal(s), %+.1f km.", n, (sched.TotalDistanceM-before)/1000))
	}
	if opt.Repair && len(left) > 0 {
		var inserted []string
		order, left, inserted = repair(p, m, order, left, fixed)
		if len(inserted) > 0 {
			if opt.TwoOpt {
				order, _ = twoOpt(p, m, order, fixed, opt.MaxPasses)
			}
			sched = Evaluate(p, m, order)
			res.Steps = append(res.Steps, fmt.Sprintf("Insertion repair fitted %v.", inserted))
		} else {
			res.Steps = append(res.Steps, "Insertion repair found no feasible position for the remaining stops.")
		}
	}
	for _, i := range left {
		st := p.Stops[i]
		res.Unassigned = append(res.Unassigned, Unassigned{
			StopID: st.ID, Reference: st.Reference, Code: "infeasible_in_sequence",
			Reason: fmt.Sprintf("Fits on its own, but not after the other stops: every position in this route misses the window closing %s.", clock(st.WindowEnd, p.Location)),
		})
	}
	sort.SliceStable(res.Unassigned, func(a, b int) bool { return res.Unassigned[a].Reference < res.Unassigned[b].Reference })
	res.Order = order
	res.Schedule = sched
	return res
}

func precheck(p Problem, m Matrix, i int) (Unassigned, bool) {
	st := p.Stops[i]
	u := Unassigned{StopID: st.ID, Reference: st.Reference}
	if !st.WindowEnd.After(p.StartAt) {
		u.Code = "window_closed"
		u.Reason = fmt.Sprintf("Window closed at %s, before the plan starts at %s.", clock(st.WindowEnd, p.Location), clock(p.StartAt, p.Location))
		return u, true
	}
	arrive := p.StartAt.Add(secs(m.Dur[0][i+1]))
	start := arrive
	if start.Before(st.WindowStart) {
		start = st.WindowStart
	}
	if start.After(st.WindowEnd) {
		u.Code = "window_unreachable"
		u.Reason = fmt.Sprintf("Even driving directly from %s (%.1f km, about %d min estimated), arrival is %s, after the window closes at %s.",
			nonEmpty(p.StartLabel, "the start position"), m.Dist[0][i+1]/1000, int(m.Dur[0][i+1]/60+0.5),
			clock(arrive, p.Location), clock(st.WindowEnd, p.Location))
		return u, true
	}
	if !p.ShiftEnd.IsZero() && start.Add(st.Service).After(p.ShiftEnd) {
		u.Code = "beyond_shift_end"
		u.Reason = fmt.Sprintf("Earliest service would finish after the shift ends at %s.", clock(p.ShiftEnd, p.Location))
		return u, true
	}
	return u, false
}

func nearestNeighbour(p Problem, m Matrix, pinned int, candidates []int) []int {
	var order []int
	t := p.StartAt
	cur := 0
	if pinned >= 0 {
		order = append(order, pinned)
		st := p.Stops[pinned]
		arrive := t.Add(secs(m.Dur[0][pinned+1]))
		if arrive.Before(st.WindowStart) {
			arrive = st.WindowStart
		}
		t = arrive.Add(st.Service)
		cur = pinned + 1
	}
	remaining := append([]int(nil), candidates...)
	for len(remaining) > 0 {
		best, bestPos := -1, -1
		var bestStart time.Time
		var bestDist float64
		for pos, j := range remaining {
			st := p.Stops[j]
			start := t.Add(secs(m.Dur[cur][j+1]))
			if start.Before(st.WindowStart) {
				start = st.WindowStart
			}
			if start.After(st.WindowEnd) {
				continue
			}
			if !p.ShiftEnd.IsZero() && start.Add(st.Service).After(p.ShiftEnd) {
				continue
			}
			d := m.Dist[cur][j+1]
			if best == -1 || start.Before(bestStart) || (start.Equal(bestStart) && d < bestDist) {
				best, bestPos, bestStart, bestDist = j, pos, start, d
			}
		}
		if best == -1 {
			break
		}
		order = append(order, best)
		remaining = append(remaining[:bestPos], remaining[bestPos+1:]...)
		t = bestStart.Add(p.Stops[best].Service)
		cur = best + 1
	}
	return order
}

// twoOpt reverses segments order[i..k] (i >= fixed) while that shortens the route and keeps it
// feasible. It restarts after each accepted move and stops after maxPasses full scans.
func twoOpt(p Problem, m Matrix, order []int, fixed, maxPasses int) ([]int, int) {
	best := append([]int(nil), order...)
	bestS := Evaluate(p, m, best)
	improvements := 0
	for pass := 0; pass < maxPasses; pass++ {
		improved := false
		for i := fixed; i < len(best)-1 && !improved; i++ {
			for k := i + 1; k < len(best); k++ {
				cand := append([]int(nil), best...)
				reverse(cand[i : k+1])
				s := Evaluate(p, m, cand)
				if s.Feasible() && s.TotalDistanceM < bestS.TotalDistanceM-1 {
					best, bestS = cand, s
					improvements++
					improved = true
					break
				}
			}
		}
		if !improved {
			break
		}
	}
	return best, improvements
}

func repair(p Problem, m Matrix, order, left []int, fixed int) ([]int, []int, []string) {
	var inserted []string
	var still []int
	for _, j := range left {
		bestPos := -1
		bestD := 0.0
		for pos := fixed; pos <= len(order); pos++ {
			cand := make([]int, 0, len(order)+1)
			cand = append(cand, order[:pos]...)
			cand = append(cand, j)
			cand = append(cand, order[pos:]...)
			s := Evaluate(p, m, cand)
			if s.Feasible() && (bestPos == -1 || s.TotalDistanceM < bestD) {
				bestPos, bestD = pos, s.TotalDistanceM
			}
		}
		if bestPos == -1 {
			still = append(still, j)
			continue
		}
		cand := make([]int, 0, len(order)+1)
		cand = append(cand, order[:bestPos]...)
		cand = append(cand, j)
		cand = append(cand, order[bestPos:]...)
		order = cand
		inserted = append(inserted, p.Stops[j].Reference)
	}
	return order, still, inserted
}

// Exact enumerates every feasible sequence (with pruning) and returns the one that serves the
// most stops, breaking ties by distance. It exists to measure the heuristic on small fixtures and
// refuses problems larger than opt.MaxExactSize stops.
func Exact(p Problem, m Matrix, opt Options) (Result, error) {
	limit := opt.MaxExactSize
	if limit == 0 {
		limit = 8
	}
	if len(p.Stops) > limit {
		return Result{}, fmt.Errorf("exact search limited to %d stops, got %d", limit, len(p.Stops))
	}
	pinned := -1
	for i, st := range p.Stops {
		if p.PinnedFirst != "" && st.ID == p.PinnedFirst {
			pinned = i
		}
	}
	var bestOrder []int
	bestServed, bestDist := -1, 0.0
	used := make([]bool, len(p.Stops))
	var cur []int
	var dfs func(t time.Time, node int, dist float64)
	dfs = func(t time.Time, node int, dist float64) {
		if len(cur) > bestServed || (len(cur) == bestServed && dist < bestDist) {
			bestServed, bestDist = len(cur), dist
			bestOrder = append([]int(nil), cur...)
		}
		for j := range p.Stops {
			if used[j] {
				continue
			}
			st := p.Stops[j]
			start := t.Add(secs(m.Dur[node][j+1]))
			if start.Before(st.WindowStart) {
				start = st.WindowStart
			}
			if start.After(st.WindowEnd) {
				continue
			}
			if !p.ShiftEnd.IsZero() && start.Add(st.Service).After(p.ShiftEnd) {
				continue
			}
			used[j] = true
			cur = append(cur, j)
			dfs(start.Add(st.Service), j+1, dist+m.Dist[node][j+1])
			cur = cur[:len(cur)-1]
			used[j] = false
		}
	}
	if pinned >= 0 {
		st := p.Stops[pinned]
		start := p.StartAt.Add(secs(m.Dur[0][pinned+1]))
		if start.Before(st.WindowStart) {
			start = st.WindowStart
		}
		used[pinned] = true
		cur = append(cur, pinned)
		dfs(start.Add(st.Service), pinned+1, m.Dist[0][pinned+1])
	} else {
		dfs(p.StartAt, 0, 0)
	}
	res := Result{Algorithm: "exact_enumeration", Order: bestOrder, Schedule: Evaluate(p, m, bestOrder)}
	served := map[int]bool{}
	for _, i := range bestOrder {
		served[i] = true
	}
	for i, st := range p.Stops {
		if !served[i] {
			res.Unassigned = append(res.Unassigned, Unassigned{StopID: st.ID, Reference: st.Reference, Code: "not_served_by_optimum", Reason: "No feasible sequence includes this stop together with the others served."})
		}
	}
	return res, nil
}

// Summary condenses a schedule for side-by-side comparison.
type Summary struct {
	Label          string    `json:"label"`
	Served         int       `json:"served"`
	Late           int       `json:"late"`
	Unassigned     int       `json:"unassigned"`
	TotalDistanceM float64   `json:"total_distance_m"`
	TotalDurationS float64   `json:"total_duration_s"`
	EndAt          time.Time `json:"end_at"`
	ShiftOverrun   bool      `json:"shift_overrun"`
}

func Summarize(label string, s Schedule, unassigned int) Summary {
	return Summary{Label: label, Served: len(s.Stops), Late: s.LateCount, Unassigned: unassigned,
		TotalDistanceM: s.TotalDistanceM, TotalDurationS: s.TotalDurationS, EndAt: s.EndAt, ShiftOverrun: s.ShiftOverrun}
}

func secs(s float64) time.Duration { return time.Duration(s * float64(time.Second)) }

func clock(t time.Time, loc *time.Location) string {
	if loc != nil {
		t = t.In(loc)
	}
	return t.Format("15:04")
}

func nonEmpty(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

func reverse(a []int) {
	for i, j := 0, len(a)-1; i < j; i, j = i+1, j-1 {
		a[i], a[j] = a[j], a[i]
	}
}

func minus(all, taken []int) []int {
	in := map[int]bool{}
	for _, t := range taken {
		in[t] = true
	}
	var out []int
	for _, a := range all {
		if !in[a] {
			out = append(out, a)
		}
	}
	return out
}
