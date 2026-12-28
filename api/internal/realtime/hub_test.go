package realtime

import (
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"
)

func ev(ws string, seq int64, drivers ...string) Event {
	return Event{Seq: seq, Type: "order.updated", WorkspaceID: ws, At: time.Now(), Data: json.RawMessage(`{}`), AudienceDrivers: drivers}
}

func drain(c *Client) []int64 {
	var out []int64
	for {
		select {
		case b := <-c.Send:
			var m ClientMessage
			_ = json.Unmarshal(b, &m)
			out = append(out, m.Seq)
		default:
			return out
		}
	}
}

func TestScopingByWorkspaceAndDriver(t *testing.T) {
	h := NewHub()
	disp := NewClient("d", "ws1", "dispatcher", "", 16, nil)
	drvA := NewClient("a", "ws1", "driver", "A", 16, nil)
	drvB := NewClient("b", "ws1", "driver", "B", 16, nil)
	other := NewClient("o", "ws2", "dispatcher", "", 16, nil)
	for _, c := range []*Client{disp, drvA, drvB, other} {
		h.Register(c)
		c.Resume(0, h)
	}
	h.Dispatch(ev("ws1", 1, "A"))
	h.Dispatch(Event{Type: "driver.locations", WorkspaceID: "ws1", Ephemeral: true, Data: json.RawMessage(`[]`)})
	h.Dispatch(Event{Seq: 2, Type: "conflict.opened", WorkspaceID: "ws1", DispatchOnly: true, AudienceDrivers: []string{"A"}, Data: json.RawMessage(`{}`)})

	if got := len(drain(disp)); got != 3 {
		t.Fatalf("dispatcher got %d messages, want 3", got)
	}
	if got := drain(drvA); len(got) != 1 || got[0] != 1 {
		t.Fatalf("driver A got %v, want only seq 1 (no locations, no dispatch-only events)", got)
	}
	if got := drain(drvB); len(got) != 0 {
		t.Fatalf("driver B got %v, want nothing", got)
	}
	if got := drain(other); len(got) != 0 {
		t.Fatalf("other workspace got %v", got)
	}
}

func TestPausedClientKeepsOrderAcrossReplay(t *testing.T) {
	h := NewHub()
	c := NewClient("d", "ws1", "dispatcher", "", 16, nil)
	h.Register(c)
	// Live events arrive while the handler is still replaying 1..3 from the outbox.
	h.Dispatch(ev("ws1", 3))
	h.Dispatch(ev("ws1", 4))
	h.Dispatch(ev("ws1", 5))
	c.Resume(3, h)           // replay sent up to 3
	h.Dispatch(ev("ws1", 5)) // duplicate from an at-least-once publish
	h.Dispatch(ev("ws1", 6))
	got := drain(c)
	want := []int64{4, 5, 6}
	if len(got) != len(want) {
		t.Fatalf("got %v want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v want %v", got, want)
		}
	}
}

func TestSlowConsumerIsDisconnectedNotBlocked(t *testing.T) {
	h := NewHub()
	var closed atomic.Int32
	c := NewClient("d", "ws1", "dispatcher", "", 2, func() { closed.Add(1) })
	h.Register(c)
	c.Resume(0, h)
	done := make(chan struct{})
	go func() {
		for i := int64(1); i <= 10; i++ {
			h.Dispatch(ev("ws1", i))
		}
		// Ephemeral messages beyond the buffer are dropped, not fatal.
		for i := 0; i < 10; i++ {
			h.Dispatch(Event{Type: "driver.locations", WorkspaceID: "ws1", Ephemeral: true, Data: json.RawMessage(`[]`)})
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Dispatch blocked on a slow client")
	}
	time.Sleep(50 * time.Millisecond)
	if closed.Load() != 1 {
		t.Fatalf("CloseSlow called %d times, want exactly 1", closed.Load())
	}
	if h.Stats().DroppedEphemeral == 0 {
		t.Fatal("expected dropped ephemeral messages to be counted")
	}
}
