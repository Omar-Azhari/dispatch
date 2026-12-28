// Package realtime fans domain events and location updates out to WebSocket clients.
//
// Two classes of message travel through it:
//   - durable domain events, which come from the transactional outbox, carry a per-workspace
//     sequence number and can be replayed after a reconnect;
//   - ephemeral location batches, which are coalesced, carry no sequence and may be dropped under
//     backpressure because the newest-position snapshot supersedes them.
//
// The Broker carries messages between API instances (Redis pub/sub, or in-process memory when
// only one instance runs). The Hub delivers them to the sockets connected to this instance.
package realtime

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"
)

// Event is the broker envelope. Audience fields never leave the server.
type Event struct {
	Seq             int64           `json:"seq,omitempty"`
	Type            string          `json:"type"`
	WorkspaceID     string          `json:"workspace_id"`
	At              time.Time       `json:"at"`
	CorrelationID   string          `json:"correlation_id,omitempty"`
	Data            json.RawMessage `json:"data"`
	AudienceDrivers []string        `json:"audience_drivers,omitempty"`
	DispatchOnly    bool            `json:"dispatch_only,omitempty"`
	Ephemeral       bool            `json:"ephemeral,omitempty"`
}

// ClientMessage is what a socket receives.
type ClientMessage struct {
	Seq           int64           `json:"seq,omitempty"`
	Type          string          `json:"type"`
	At            time.Time       `json:"at"`
	CorrelationID string          `json:"correlation_id,omitempty"`
	Data          json.RawMessage `json:"data"`
}

func (e Event) ClientJSON() []byte {
	b, _ := json.Marshal(ClientMessage{Seq: e.Seq, Type: e.Type, At: e.At, CorrelationID: e.CorrelationID, Data: e.Data})
	return b
}

// driverOrderFields are the order fields a driver may see in a realtime event. Order events are
// written once with the dispatcher view; drivers get this reduced copy so that, for example, the
// previous driver of a reassigned order does not learn who took it over.
var driverOrderFields = []string{"id", "reference", "status", "version", "updated_at"}

// DriverJSON is the message for a driver client. Order payloads are reduced to driverOrderFields
// plus assigned_to_you; other event types are already addressed only to the drivers concerned.
func (e Event) DriverJSON(driverID string) []byte {
	if !strings.HasPrefix(e.Type, "order.") {
		return e.ClientJSON()
	}
	var full map[string]json.RawMessage
	if err := json.Unmarshal(e.Data, &full); err != nil {
		return e.ClientJSON()
	}
	reduced := make(map[string]any, len(driverOrderFields)+1)
	for _, k := range driverOrderFields {
		if v, ok := full[k]; ok {
			reduced[k] = v
		}
	}
	if v, ok := full["order_id"]; ok { // order.proof_added and similar carry only ids
		reduced["order_id"] = v
	}
	var assigned struct {
		ID string `json:"id"`
	}
	if raw, ok := full["assigned_driver"]; ok {
		_ = json.Unmarshal(raw, &assigned)
	}
	reduced["assigned_to_you"] = assigned.ID != "" && assigned.ID == driverID
	data, _ := json.Marshal(reduced)
	b, _ := json.Marshal(ClientMessage{Seq: e.Seq, Type: e.Type, At: e.At, CorrelationID: e.CorrelationID, Data: data})
	return b
}

type Broker interface {
	Publish(ctx context.Context, e Event) error
	// Subscribe calls handle for every published event until ctx ends. handle must not block.
	Subscribe(ctx context.Context, handle func(Event)) error
	Ping(ctx context.Context) error
	Name() string
	Close() error
}

// MemoryBroker delivers in-process. Correct only when a single API instance runs.
type MemoryBroker struct {
	mu   sync.RWMutex
	subs map[int]func(Event)
	next int
}

func NewMemoryBroker() *MemoryBroker { return &MemoryBroker{subs: map[int]func(Event){}} }

func (m *MemoryBroker) Name() string               { return "memory" }
func (m *MemoryBroker) Ping(context.Context) error { return nil }
func (m *MemoryBroker) Close() error               { return nil }

func (m *MemoryBroker) Publish(_ context.Context, e Event) error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, h := range m.subs {
		h(e)
	}
	return nil
}

func (m *MemoryBroker) Subscribe(ctx context.Context, handle func(Event)) error {
	m.mu.Lock()
	id := m.next
	m.next++
	m.subs[id] = handle
	m.mu.Unlock()
	<-ctx.Done()
	m.mu.Lock()
	delete(m.subs, id)
	m.mu.Unlock()
	return nil
}
