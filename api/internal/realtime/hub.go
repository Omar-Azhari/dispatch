package realtime

import (
	"context"
	"sync"
	"sync/atomic"
	"time"
)

// maxPendingWhileReplaying bounds the events buffered for a client that is still receiving its
// replay. Beyond it the client is disconnected and must resynchronise from a snapshot.
const maxPendingWhileReplaying = 2000

// Client is one connected socket as the hub sees it.
type Client struct {
	ID          string
	WorkspaceID string
	Role        string // dispatcher | viewer | driver
	DriverID    string // set for drivers
	Send        chan []byte
	// CloseSlow is called (once) when a durable event cannot be queued. The socket is closed and
	// the client resumes from its last sequence number on reconnect.
	CloseSlow func()

	slowOnce sync.Once
	mu       sync.Mutex
	paused   bool
	pending  []Event
	lastSeq  int64
}

// NewClient creates a client that starts paused: durable events are buffered until Resume, so
// the socket handler can replay missed events first without reordering.
func NewClient(id, workspaceID, role, driverID string, buffer int, closeSlow func()) *Client {
	return &Client{ID: id, WorkspaceID: workspaceID, Role: role, DriverID: driverID,
		Send: make(chan []byte, buffer), CloseSlow: closeSlow, paused: true}
}

// Allowed implements subscription scoping. Dispatchers and viewers receive the whole workspace.
// Drivers receive only events addressed to them and never see other drivers' positions.
// Payload is the bytes this client receives for an event: drivers get a reduced order view.
func (c *Client) Payload(e Event) []byte {
	if c.Role == "driver" {
		return e.DriverJSON(c.DriverID)
	}
	return e.ClientJSON()
}

func (c *Client) Allowed(e Event) bool {
	if e.WorkspaceID != c.WorkspaceID {
		return false
	}
	if c.Role == "dispatcher" || c.Role == "viewer" {
		return true
	}
	if e.DispatchOnly || e.Ephemeral {
		return false
	}
	for _, d := range e.AudienceDrivers {
		if d == c.DriverID {
			return true
		}
	}
	return false
}

// Resume marks replay as complete up to seq and flushes events that arrived meanwhile.
func (c *Client) Resume(seq int64, h *Hub) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if seq > c.lastSeq {
		c.lastSeq = seq
	}
	for _, e := range c.pending {
		c.deliverLocked(e, h)
	}
	c.pending = nil
	c.paused = false
}

func (c *Client) deliverLocked(e Event, h *Hub) {
	if e.Seq > 0 && e.Seq <= c.lastSeq {
		return
	}
	select {
	case c.Send <- c.Payload(e):
		h.delivered.Add(1)
		if e.Seq > 0 {
			c.lastSeq = e.Seq
		}
	default:
		if e.Ephemeral {
			h.dropped.Add(1)
			return
		}
		c.markSlow(h)
	}
}

func (c *Client) markSlow(h *Hub) {
	c.slowOnce.Do(func() {
		h.slow.Add(1)
		if c.CloseSlow != nil {
			go c.CloseSlow()
		}
	})
}

func (c *Client) offer(e Event, h *Hub) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.paused {
		if e.Ephemeral {
			return // the snapshot the client just loaded supersedes it
		}
		if len(c.pending) >= maxPendingWhileReplaying {
			c.markSlow(h)
			return
		}
		c.pending = append(c.pending, e)
		return
	}
	c.deliverLocked(e, h)
}

type HubStats struct {
	Clients           int64 `json:"clients"`
	Delivered         int64 `json:"delivered"`
	DroppedEphemeral  int64 `json:"dropped_ephemeral"`
	SlowDisconnects   int64 `json:"slow_disconnects"`
	BrokerEvents      int64 `json:"broker_events"`
	LastBrokerEventAt int64 `json:"last_broker_event_unix_ms"`
}

type Hub struct {
	mu      sync.RWMutex
	clients map[string]map[*Client]struct{}

	clientsN, delivered, dropped, slow, brokerEvents, lastEvent atomic.Int64
}

func NewHub() *Hub { return &Hub{clients: map[string]map[*Client]struct{}{}} }

func (h *Hub) Register(c *Client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	set, ok := h.clients[c.WorkspaceID]
	if !ok {
		set = map[*Client]struct{}{}
		h.clients[c.WorkspaceID] = set
	}
	set[c] = struct{}{}
	h.clientsN.Add(1)
}

func (h *Hub) Unregister(c *Client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if set, ok := h.clients[c.WorkspaceID]; ok {
		if _, present := set[c]; present {
			delete(set, c)
			h.clientsN.Add(-1)
		}
		if len(set) == 0 {
			delete(h.clients, c.WorkspaceID)
		}
	}
}

// Dispatch delivers an event to every allowed local client without blocking.
func (h *Hub) Dispatch(e Event) {
	h.brokerEvents.Add(1)
	h.lastEvent.Store(time.Now().UnixMilli())
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients[e.WorkspaceID] {
		if c.Allowed(e) {
			c.offer(e, h)
		}
	}
}

// Run subscribes the hub to the broker until ctx ends, retrying with capped backoff.
func (h *Hub) Run(ctx context.Context, b Broker, onError func(error)) {
	backoff := 250 * time.Millisecond
	for ctx.Err() == nil {
		err := b.Subscribe(ctx, h.Dispatch)
		if ctx.Err() != nil {
			return
		}
		if err != nil && onError != nil {
			onError(err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 10*time.Second {
			backoff *= 2
		}
	}
}

func (h *Hub) Stats() HubStats {
	return HubStats{
		Clients: h.clientsN.Load(), Delivered: h.delivered.Load(), DroppedEphemeral: h.dropped.Load(),
		SlowDisconnects: h.slow.Load(), BrokerEvents: h.brokerEvents.Load(), LastBrokerEventAt: h.lastEvent.Load(),
	}
}
