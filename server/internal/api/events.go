package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"net/http"
	"net/url"
	"sync"
	"time"
)

type page struct {
	user, hash, device, ip string
	control, panel         bool
	notices                chan M
	revoked                chan struct{}
}
type hub struct {
	mu       sync.Mutex
	pending  sync.WaitGroup
	pages    map[*page]bool
	closing  bool
	exits    map[string]time.Time
	lastExit map[string]time.Time
}

// init creates the page registry without starting background workers.
func (h *hub) init() {
	h.pages = make(map[*page]bool)
	h.exits = map[string]time.Time{}
	h.lastExit = map[string]time.Time{}
}

// begin counts in-flight requests including connections hijacked by WebSocket upgrades.
func (h *hub) begin() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closing {
		return false
	}
	h.pending.Add(1)
	return true
}

// Close drains live requests before the audit writer and database are closed.
func (s *Server) Close() {
	h := &s.live
	h.mu.Lock()
	h.closing = true
	h.mu.Unlock()
	s.geoCancel()
	h.revoke("", "")
	s.mirrors.Close()
	h.pending.Wait()
	s.records.history.Close()
}

// revoke wakes all matching handlers without holding a lock around network writes.
func (h *hub) revoke(user, hash string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for p, active := range h.pages {
		if active && (user == "" || user == p.user) && (hash == "" || hash == p.hash) {
			h.pages[p] = false
			close(p.revoked)
		}
	}
}

// register adds a page only while the server is still accepting operations.
func (h *hub) register(p *page) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closing {
		return false
	}
	if p.device == "" {
		delete(h.exits, p.user)
	}
	h.pages[p] = true
	return true
}

// unregister removes the closed connection from the presence registry.
func (h *hub) unregister(p *page) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.pages, p)
	if p.device == "" && !h.closing && h.offline(p.user) {
		h.exits[p.user] = time.Now().Add(time.Minute)
	}
}

// acceptSocket relies on the origin allowlist checked by boundary before the upgrade.
func acceptSocket(w http.ResponseWriter, r *http.Request) (*websocket.Conn, error) {
	options := &websocket.AcceptOptions{}
	if origin, e := url.Parse(r.Header.Get("Origin")); e == nil && origin.Host != "" {
		options.OriginPatterns = []string{origin.Host}
	}
	return websocket.Accept(w, r, options)
}

// eventStream keeps heartbeat input separate from the fixed session-validation interval.
func (s *Server) eventStream(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if !u.Active() {
		fail(w, 403, "account expired")
		return
	}
	c, e := acceptSocket(w, r)
	if e != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(4096)
	p := &page{ip: u.ip, user: u.Name, hash: u.Hash, notices: make(chan M, 16), revoked: make(chan struct{})}
	if !s.live.register(p) {
		return
	}
	defer s.live.unregister(p)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go func() {
		defer cancel()
		for {
			if _, _, e := c.Read(ctx); e != nil {
				return
			}
		}
	}()
	send := func(data M) error {
		deadline, done := context.WithTimeout(ctx, 2*time.Second)
		defer done()
		return wsjson.Write(deadline, c, data)
	}
	valid := func() bool { return s.sessionValid(u) }
	if !valid() {
		c.Close(4403, "session revoked")
		return
	}
	id := storage.Token(16)
	s.records.join(p, id, "", u.ip, r.UserAgent())
	defer s.records.leave(id)
	if send(M{"type": "hello", "username": u.Name, "client_id": id, "sessions": s.publicSessions(u)}) != nil {
		return
	}
	ticker := time.NewTicker(time.Duration(max(1, s.cfg.Int("EVENT_SESSION_RECHECK_SECONDS", 10))) * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-p.revoked:
			c.Close(4403, "session revoked")
			return
		case <-ticker.C:
			if !valid() {
				c.Close(4403, "session revoked")
				return
			}
		case m := <-p.notices:
			if send(m) != nil {
				return
			}
		}
	}
}
