package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/realtime"
)

const (
	wsSendBuffer   = 256
	wsReplayLimit  = 1000
	wsPingInterval = 20 * time.Second
	wsWriteTimeout = 10 * time.Second
)

type helloMsg struct {
	Type  string `json:"type"`
	Since *int64 `json:"since"`
}

type welcomeMsg struct {
	Type       string    `json:"type"`
	Resume     string    `json:"resume"` // fresh | replayed | resync_required
	Replayed   int       `json:"replayed"`
	HeadSeq    int64     `json:"head_seq"`
	Role       string    `json:"role"`
	ServerTime time.Time `json:"server_time"`
	ClientID   string    `json:"client_id"`
}

// handleRealtime upgrades an authenticated request to a WebSocket. Protocol:
//
//	client → {"type":"hello","since":<last seq or null>}
//	server → {"type":"welcome","resume":"replayed"|"resync_required"|"fresh",...}
//	server → replayed events in sequence order, then live events
//
// Subscriptions are decided by the server from the session's role; a client cannot ask for
// another workspace or another driver's events.
func (s *Server) handleRealtime(w http.ResponseWriter, r *http.Request) {
	p := principal(r)
	if p.UserID == "" {
		writeError(w, r, apperr.ErrUnauthenticated)
		return
	}
	if p.Role == "driver" && p.DriverID == "" {
		writeError(w, r, apperr.Forbidden("No driver profile for this account."))
		return
	}
	if p.SessionKind == "cookie" {
		// Browsers always send Origin on WebSocket handshakes; refuse other sites (CSWSH).
		if o := r.Header.Get("Origin"); o == "" || !s.originAllowed(o) {
			writeError(w, r, apperr.Forbidden("Cross-origin WebSocket refused."))
			return
		}
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: s.originHosts()})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(4096)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	helloCtx, helloCancel := context.WithTimeout(ctx, 5*time.Second)
	var hello helloMsg
	_, data, err := conn.Read(helloCtx)
	helloCancel()
	if err != nil {
		conn.Close(websocket.StatusPolicyViolation, "expected hello")
		return
	}
	if json.Unmarshal(data, &hello) != nil || hello.Type != "hello" {
		conn.Close(websocket.StatusPolicyViolation, "expected hello")
		return
	}

	client := realtime.NewClient(uuid.NewString(), p.WorkspaceID, p.Role, p.DriverID, wsSendBuffer, func() {
		conn.Close(4008, "slow consumer: reconnect and resume")
		cancel()
	})
	s.hub.Register(client)
	defer s.hub.Unregister(client)

	welcome := welcomeMsg{Type: "welcome", Role: p.Role, ServerTime: time.Now().UTC(), ClientID: client.ID, Resume: "fresh"}
	var last int64
	if hello.Since != nil {
		events, head, ok, err := s.svc.Replay(ctx, p.WorkspaceID, *hello.Since, wsReplayLimit)
		if err != nil {
			conn.Close(websocket.StatusInternalError, "replay failed")
			return
		}
		welcome.HeadSeq = head
		last = head
		if ok {
			welcome.Resume = "replayed"
			for _, e := range events {
				if client.Allowed(e) {
					welcome.Replayed++
				}
			}
			if err := s.writeWS(ctx, conn, welcome); err != nil {
				return
			}
			for _, e := range events {
				if !client.Allowed(e) {
					continue
				}
				if err := writeRaw(ctx, conn, client.Payload(e)); err != nil {
					return
				}
			}
		} else {
			welcome.Resume = "resync_required"
			if err := s.writeWS(ctx, conn, welcome); err != nil {
				return
			}
		}
	} else {
		head, err := s.headSeq(ctx, p.WorkspaceID)
		if err != nil {
			return
		}
		welcome.HeadSeq, last = head, head
		if err := s.writeWS(ctx, conn, welcome); err != nil {
			return
		}
	}
	client.Resume(last, s.hub)
	if p.Role == "driver" {
		_ = s.svc.Presence.Touch(ctx, p.WorkspaceID, p.DriverID, 45*time.Second)
	}

	// Reader: app-level pings only; anything else is ignored. Exits on close or error.
	go func() {
		defer cancel()
		for {
			_, msg, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var m struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(msg, &m) == nil && m.Type == "ping" {
				select {
				case client.Send <- []byte(`{"type":"pong"}`):
				default:
				}
			}
		}
	}()

	ping := time.NewTicker(wsPingInterval)
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			conn.Close(websocket.StatusGoingAway, "closing")
			return
		case <-s.shutdown:
			conn.Close(websocket.StatusGoingAway, "server restarting; reconnect")
			return
		case msg := <-client.Send:
			if err := writeRaw(ctx, conn, msg); err != nil {
				return
			}
		case <-ping.C:
			pctx, pcancel := context.WithTimeout(ctx, wsWriteTimeout)
			err := conn.Ping(pctx)
			pcancel()
			if err != nil {
				return
			}
			if p.Role == "driver" {
				_ = s.svc.Presence.Touch(ctx, p.WorkspaceID, p.DriverID, 45*time.Second)
			}
		}
	}
}

func (s *Server) writeWS(ctx context.Context, conn *websocket.Conn, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return writeRaw(ctx, conn, b)
}

func writeRaw(ctx context.Context, conn *websocket.Conn, b []byte) error {
	wctx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
	defer cancel()
	err := conn.Write(wctx, websocket.MessageText, b)
	if errors.Is(err, context.Canceled) {
		return err
	}
	return err
}

func (s *Server) originHosts() []string {
	var out []string
	for _, o := range s.cfg.AllowedOrigins {
		if u, err := url.Parse(o); err == nil && u.Host != "" {
			out = append(out, u.Host)
		}
	}
	return out
}
