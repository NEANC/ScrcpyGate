package api

import (
	"crypto/subtle"
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"slices"
	"strings"
	"sync"
	"time"
)

type recordBook struct {
	mu                                                sync.Mutex
	live                                              map[string]*terminal
	sessions                                          map[string]*recording
	history                                           *storage.History
	bytes, limit, grace, ttl, uploadLimit, entryLimit int
}
type terminal struct {
	*page
	id, browser, ip, kind string
}
type participant struct {
	client, user, hash, browser, seat, token, waiter, state string
	away                                                    bool
	upload                                                  *submission
}
type submission struct {
	id, digest, offered string
	size, entries       int
	received            int64
	snapshot            json.RawMessage
}
type recording struct {
	id, device, publicID                string
	owner                               *participant
	selective                           bool
	created, expires, stopped, deadline float64
	people                              []*participant
	reserved                            map[string]bool
	bytes                               int
}

// initRecords reads the existing size and time limits once at startup.
func (s *Server) initRecords() error {
	h, e := storage.OpenHistory(s.db.Dir)
	if e != nil {
		return e
	}
	limit := func(key string, def, low, high int) int {
		return min(high, max(low, s.cfg.Int("MIRROR_RECORD_"+key, def)))
	}
	s.records = recordBook{history: h, live: map[string]*terminal{}, sessions: map[string]*recording{},
		limit: limit("MAX_PARTICIPANTS", 12, 1, 64), ttl: limit("TTL_SECONDS", 900, 60, 3600), grace: limit("UPLOAD_GRACE_SECONDS", 20, 2, 300),
		uploadLimit: limit("UPLOAD_MAX_BYTES", 2<<20, 32768, 16<<20), entryLimit: limit("MAX_ENTRIES", 20000, 50, 200000)}
	if e = h.Purge(); e != nil {
		h.Close()
	}
	return e
}

// join only exposes event pages and foreground video viewers, never control or grid sockets.
func (b *recordBook) join(p *page, id, browser, ip, agent string) {
	kind := "desktop"
	ua := strings.ToLower(agent)
	switch {
	case agent == "":
		kind = "unknown"
	case strings.Contains(ua, "ipad") || strings.Contains(ua, "tablet") || strings.Contains(ua, "android") && !strings.Contains(ua, "mobile"):
		kind = "tablet"
	case strings.Contains(ua, "mobile") || strings.Contains(ua, "iphone") || strings.Contains(ua, "android"):
		kind = "phone"
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.live[id] = &terminal{p, id, browser[:min(len(browser), 64)], ip, kind}
}

// connected excludes a revoked socket even before the writer processes the close.
func (t *terminal) connected() bool {
	if t == nil {
		return false
	}
	select {
	case <-t.revoked:
		return false
	default:
		return true
	}
}

// send never waits on a slow browser while holding the recording lock.
func (t *terminal) send(m M) bool {
	if !t.connected() {
		return false
	}
	select {
	case t.notices <- m:
		return true
	default:
		return false
	}
}

// leave releases the old client ID before notifying any authenticated resume waiter.
func (b *recordBook) leave(id string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.live, id)
	for _, r := range b.sessions {
		p := r.find(id)
		role := "participant"
		if r.owner.client == id {
			p = r.owner
			role = "initiator"
		}
		if p == nil {
			continue
		}
		p.away = true
		if p.waiter != "" {
			b.live[p.waiter].send(M{"type": "record_resume_ready", "session": r.id, "role": role, "client_id": p.waiter})
		}
		if role == "participant" {
			if p.state == "invited" {
				r.people = slices.DeleteFunc(r.people, func(v *participant) bool { return v == p })
				b.delta(r, nil, id)
			} else {
				b.delta(r, p)
			}
		}
	}
}

// streamStopped keeps consent available for a reconnect within the recording lifetime.
func (b *recordBook) streamStopped(device string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, r := range b.sessions {
		if r.device != device || r.stopped != 0 {
			continue
		}
		for _, p := range r.people {
			p.away = true
			b.live[p.client].send(M{"type": "record_stream_stopped", "session": r.id, "reason": "stream_stopped"})
		}
		b.live[r.owner.client].send(M{"type": "record_session", "session": r.public(), "role": "initiator"})
	}
}

// purge periodically clears pending bytes even when recording clients have disappeared.
func (b *recordBook) purge(now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.expire(float64(now.UnixMilli()) / 1000)
}

// expire is called under the same lock as admission and receipt accounting.
func (b *recordBook) expire(now float64) {
	for k, r := range b.sessions {
		if now >= r.expires {
			b.bytes -= r.bytes
			delete(b.sessions, k)
		}
	}
}

// recordNow matches the Python timestamps in seconds.
func recordNow() float64 { return float64(time.Now().UnixMilli()) / 1000 }

// public returns a detached snapshot without a session hash, receipt or resume token.
func (p *participant) public() M {
	return M{"client_id": p.client, "participant_id": p.seat, "browser_id": p.browser, "username": p.user, "state": p.state,
		"responded": p.state != "invited", "uploaded": p.state == "uploaded", "upload_pending": p.upload != nil && p.upload.snapshot != nil, "away": p.away}
}

// public keeps credential material out of queued notifications and status requests.
func (r *recording) public() M {
	people := []M{}
	for _, p := range r.people {
		people = append(people, p.public())
	}
	return M{"session": r.id, "device_id": r.publicID, "initiator": r.owner.user, "initiator_client_id": r.owner.client,
		"selective": r.selective, "remaining_seconds": max(1, int(r.expires-recordNow())), "created_at": int64(r.created), "expires_at": int64(r.expires),
		"stopped": r.stopped != 0, "upload_deadline": int64(r.deadline), "participants": people}
}

// find resolves the current connection, never a previous client ID.
func (r *recording) find(id string) *participant {
	for _, p := range r.people {
		if p.client == id {
			return p
		}
	}
	return nil
}

// delta sends one bounded roster change to the initiating viewer.
func (b *recordBook) delta(r *recording, p *participant, removed ...string) {
	m := M{"type": "record_participant", "session": r.id, "removed_client_ids": append([]string{}, removed...), "participant": nil}
	if p != nil {
		m["participant"] = p.public()
	}
	b.live[r.owner.client].send(m)
}

// seats counts reserved terminals and accounts only once.
func (r *recording) seats() int {
	n := len(r.reserved)
	for _, p := range r.people {
		if p.state == "invited" || p.state == "accepted" {
			n++
		}
	}
	return n
}

// newParticipant binds a seat to its original authenticated browser.
func (t *terminal) newParticipant() *participant {
	return &participant{client: t.id, user: t.user, hash: t.hash, browser: t.browser, seat: t.id, state: "invited"}
}

// matches requires a private per-seat credential in addition to the original login and browser.
func (p *participant) matches(t *terminal, token string) bool {
	return t.connected() && p.user == t.user && p.hash == t.hash && p.browser == t.browser && len(token) == 43 && subtle.ConstantTimeCompare([]byte(p.token), []byte(token)) == 1
}

// invite queues a request before consuming capacity.
func (b *recordBook) invite(r *recording, t *terminal) bool {
	if !t.connected() || t.device != r.device || t.id == r.owner.client {
		return false
	}
	p := r.find(t.id)
	if p != nil && p.state != "invited" || p == nil && r.seats() >= b.limit {
		return false
	}
	if !t.send(M{"type": "record_invite", "session": r.id, "initiator": r.owner.user, "client_id": t.id, "selective": r.selective, "expires_at": int64(r.expires), "ttl_seconds": max(0, int(r.expires-recordNow()))}) {
		return false
	}
	if p == nil {
		p = t.newParticipant()
		r.people = append(r.people, p)
		b.delta(r, p)
	}
	return true
}

// uploadNotice is also returned over HTTP on a successful participant reconnect.
func (b *recordBook) uploadNotice(r *recording, id string) M {
	return M{"type": "record_upload_request", "session": r.id, "deadline": int64(r.deadline), "grace_seconds": b.grace, "client_id": id}
}

// attach restores only a proven seat after the previous socket retires.
func (b *recordBook) attach(t *terminal, a recordInput, active, claim *recording) M {
	out := M{"ok": true, "role": "none", "delivered": false}
	r := active
	var p *participant
	if claim != nil && a.Session != "" {
		if a.Role == "initiator" && claim.owner.matches(t, a.Resume) {
			p = claim.owner
		}
		if a.Role == "participant" {
			for _, v := range claim.people {
				if v.matches(t, a.Resume) {
					if v.state == "uploaded" {
						return M{"ok": true, "role": "upload_confirmed", "delivered": true}
					}
					if v.state == "accepted" && (claim.stopped == 0 || claim.deadline > recordNow() || v.upload != nil) {
						p = v
					}
					break
				}
			}
		}
		if p != nil {
			r = claim
			out["expires_in_ms"] = max(0, int((r.expires-recordNow())*1000))
			if p.client != t.id {
				if b.live[p.client].connected() || p.waiter != t.id && b.live[p.waiter].connected() {
					if !b.live[p.waiter].connected() {
						p.waiter = t.id
					}
					out["role"], out["stopped"] = "resume_pending", r.stopped != 0
					return out
				}
				old := p.client
				r.people = slices.DeleteFunc(r.people, func(v *participant) bool { return v.client == t.id && v.state == "invited" })
				p.client, p.waiter, p.away = t.id, "", false
				if p != r.owner {
					b.delta(r, p, old)
				}
			}
		}
	}
	if r == nil {
		return out
	}
	role := "participant"
	if t.id == r.owner.client {
		role = "initiator"
	} else {
		if p == nil {
			p = r.find(t.id)
		}
		if p == nil && (!r.selective || r.reserved["u:"+t.user] || r.reserved["t:"+t.hash]) {
			delete(r.reserved, "u:"+t.user)
			delete(r.reserved, "t:"+t.hash)
			if r.seats() >= b.limit {
				out["role"] = "rejected"
				return out
			}
		} else if p == nil || p.state == "declined" || p.state == "left" {
			return out
		}
		if p == nil || p.state == "invited" {
			out["role"], out["delivered"] = "invited", b.invite(r, t)
			return out
		}
		if r.stopped != 0 {
			if p.upload != nil {
				out["role"] = "upload_pending"
				return out
			}
			msg := b.uploadNotice(r, t.id)
			out["role"], out["upload_request"], out["delivered"] = "upload", msg, t.send(msg)
			return out
		}
	}
	state := r.public()
	out["role"], out["session"] = role, state
	if r.stopped == 0 {
		out["delivered"] = t.send(M{"type": "record_session", "session": state, "role": role, "client_id": t.id})
	}
	return out
}

// receive offers one immutable upload and requires the same endpoint to acknowledge it.
func (b *recordBook) receive(r *recording, t *terminal, a recordInput, now float64) (M, string) {
	if !r.owner.matches(t, a.Resume) || r.owner.client != a.Client {
		return nil, "not_initiator"
	}
	if r.stopped == 0 {
		return nil, "window_closed"
	}
	if a.Ack != "" {
		found := false
		for _, p := range r.people {
			u := p.upload
			if u == nil || u.id != a.Ack {
				continue
			}
			if u.snapshot != nil {
				if u.offered != t.id {
					return nil, "invalid_ack"
				}
				b.bytes -= u.size
				r.bytes -= u.size
				u.snapshot = nil
				p.state = "uploaded"
				b.live[p.client].send(M{"type": "record_upload_confirmed", "session": r.id})
			}
			found = true
			break
		}
		if !found {
			return nil, "invalid_ack"
		}
	}
	out := M{"ok": true, "session": r.public(), "acknowledged": a.Ack, "bundle": nil, "expires_in_ms": max(0, int((r.expires-now)*1000)), "in_progress": false}
	for _, p := range r.people {
		if p.state == "accepted" && now < r.deadline {
			out["in_progress"] = true
		}
		if u := p.upload; u != nil && u.snapshot != nil {
			u.offered = t.id
			out["in_progress"] = true
			out["bundle"] = M{"session": r.id, "upload_id": u.id, "from": M{"client_id": p.client, "username": p.user}, "received_at": u.received, "bytes": u.size, "participant": p.public(), "timeline": u.snapshot}
			break
		}
	}
	return out, ""
}
