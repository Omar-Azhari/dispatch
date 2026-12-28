package domain

import (
	"math"
	"testing"
	"time"
	_ "time/tzdata"
)

func TestDriverTransitions(t *testing.T) {
	allowed := map[[2]Status]bool{
		{StatusAssigned, StatusEnRoute}:  true,
		{StatusEnRoute, StatusArrived}:   true,
		{StatusEnRoute, StatusFailed}:    true,
		{StatusArrived, StatusDelivered}: true,
		{StatusArrived, StatusFailed}:    true,
	}
	for _, from := range AllStatuses {
		for _, to := range AllStatuses {
			want := allowed[[2]Status{from, to}]
			if got := CanDriverTransition(from, to); got != want {
				t.Errorf("CanDriverTransition(%s, %s) = %v, want %v", from, to, got, want)
			}
		}
	}
}

func TestTerminalStatesAcceptNothing(t *testing.T) {
	for _, s := range []Status{StatusDelivered, StatusFailed, StatusCancelled} {
		if len(NextDriverStatuses(s)) != 0 {
			t.Errorf("%s should be terminal for drivers", s)
		}
		if CanCancel(s) || CanAssign(s) || CanReassign(s) || CanUnassign(s) {
			t.Errorf("%s should not allow dispatcher changes other than requeue", s)
		}
	}
	if !CanRequeue(StatusFailed) || CanRequeue(StatusDelivered) || CanRequeue(StatusCancelled) {
		t.Error("only failed orders may be requeued")
	}
}

func TestDispatcherGuards(t *testing.T) {
	cases := []struct {
		name string
		fn   func(Status) bool
		ok   []Status
	}{
		{"assign", CanAssign, []Status{StatusPending}},
		{"reassign", CanReassign, []Status{StatusAssigned, StatusEnRoute}},
		{"unassign", CanUnassign, []Status{StatusAssigned}},
		{"edit stop", CanEditStop, []Status{StatusPending, StatusAssigned}},
		{"cancel", CanCancel, []Status{StatusPending, StatusAssigned, StatusEnRoute, StatusArrived}},
	}
	for _, c := range cases {
		okSet := map[Status]bool{}
		for _, s := range c.ok {
			okSet[s] = true
		}
		for _, s := range AllStatuses {
			if c.fn(s) != okSet[s] {
				t.Errorf("%s(%s) = %v", c.name, s, c.fn(s))
			}
		}
	}
}

func TestValidateCoordinate(t *testing.T) {
	area := MelbourneMetro
	cases := []struct {
		lat, lng float64
		ok       bool
	}{
		{-37.7840, 144.9720, true},
		{0, 0, false},
		{144.97, -37.78, false},     // swapped
		{-33.8688, 151.2093, false}, // Sydney: outside area
		{91, 144, false},
		{math.NaN(), 144.9, false},
		{-37.78, math.Inf(1), false},
	}
	for _, c := range cases {
		msg := ValidateCoordinate(c.lat, c.lng, area)
		if (msg == "") != c.ok {
			t.Errorf("ValidateCoordinate(%v, %v) = %q, want ok=%v", c.lat, c.lng, msg, c.ok)
		}
	}
	if msg := ValidateCoordinate(144.97, -37.78, area); msg != "Latitude and longitude look swapped." {
		t.Errorf("swapped coordinates message = %q", msg)
	}
}

func TestValidateWindow(t *testing.T) {
	now := time.Date(2026, 12, 25, 1, 0, 0, 0, time.UTC)
	r := DefaultWindowRules
	if msg := ValidateWindow(now.Add(time.Hour), now.Add(2*time.Hour), now, r); msg != "" {
		t.Errorf("valid window rejected: %s", msg)
	}
	bad := [][2]time.Time{
		{now.Add(2 * time.Hour), now.Add(time.Hour)},                         // end before start
		{now.Add(time.Hour), now.Add(time.Hour + 5*time.Minute)},             // too short
		{now.Add(time.Hour), now.Add(14 * time.Hour)},                        // too long
		{now.Add(-3 * time.Hour), now.Add(-time.Hour)},                       // closed
		{now.Add(15 * 24 * time.Hour), now.Add(15*24*time.Hour + time.Hour)}, // too far ahead
	}
	for i, b := range bad {
		if ValidateWindow(b[0], b[1], now, r) == "" {
			t.Errorf("case %d: invalid window accepted", i)
		}
	}
}

func TestNormalizeReference(t *testing.T) {
	if ref, msg := NormalizeReference("  ns-1009 "); ref != "NS-1009" || msg != "" {
		t.Errorf("got %q %q", ref, msg)
	}
	if _, msg := NormalizeReference("bad ref!"); msg == "" {
		t.Error("expected invalid reference")
	}
}

func TestOnTimeIsInclusive(t *testing.T) {
	ws := time.Date(2027, 3, 2, 9, 0, 0, 0, time.UTC)
	we := ws.Add(time.Hour)
	if !OnTime(ws, ws, we) || !OnTime(we, ws, we) || OnTime(we.Add(time.Second), ws, we) || OnTime(ws.Add(-time.Second), ws, we) {
		t.Error("on-time must be inclusive of both window bounds and nothing else")
	}
}

// Melbourne leaves daylight saving at 03:00 AEDT on Sunday 4 April 2027 (clocks go back to 02:00
// AEST). A shift shown as 01:30–09:30 on the wall clock that day is nine hours long.
func TestMelbourneDSTShiftLength(t *testing.T) {
	loc, err := time.LoadLocation("Australia/Melbourne")
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2027, 4, 4, 1, 30, 0, 0, loc)
	end := time.Date(2027, 4, 4, 9, 30, 0, 0, loc)
	if got := end.Sub(start); got != 9*time.Hour {
		t.Fatalf("shift length across DST end = %s, want 9h", got)
	}
	if _, off := start.Zone(); off != 11*3600 {
		t.Fatalf("start offset = %d, want +11h (AEDT)", off)
	}
	if _, off := end.Zone(); off != 10*3600 {
		t.Fatalf("end offset = %d, want +10h (AEST)", off)
	}
	// And DST start on Sunday 3 October 2027: 01:30–09:30 is seven hours.
	s2 := time.Date(2027, 10, 3, 1, 30, 0, 0, loc)
	e2 := time.Date(2027, 10, 3, 9, 30, 0, 0, loc)
	if got := e2.Sub(s2); got != 7*time.Hour {
		t.Fatalf("shift length across DST start = %s, want 7h", got)
	}
}

func TestFreshness(t *testing.T) {
	if ClassifyFreshness(10*time.Second, 30*time.Second, 2*time.Minute) != FreshLive {
		t.Error("10s should be live")
	}
	if ClassifyFreshness(90*time.Second, 30*time.Second, 2*time.Minute) != FreshRecent {
		t.Error("90s should be recent")
	}
	if ClassifyFreshness(5*time.Minute, 30*time.Second, 2*time.Minute) != FreshStale {
		t.Error("5m should be stale")
	}
}
