package api

import (
	"database/sql"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

type recordInput struct {
	Session   string           `json:"session"`
	Client    string           `json:"client_id"`
	Role      string           `json:"role"`
	Resume    string           `json:"resume_token"`
	Ack       string           `json:"ack"`
	Selective bool             `json:"selective"`
	Accept    bool             `json:"accept"`
	Targets   []string         `json:"targets"`
	Accounts  []string         `json:"accounts"`
	Terminals []string         `json:"terminals"`
	Stream    string           `json:"stream"`
	Status    string           `json:"status"`
	Entries   []storage.Sample `json:"entries"`
	Timeline  json.RawMessage  `json:"timeline"`
	count     int
}

// recordFailure preserves the browser's HTTP retry and permission distinctions.
func recordFailure(w http.ResponseWriter, code string) {
	status := 409
	switch code {
	case "invalid_payload", "client_required":
		status = 400
	case "not_invited", "not_accepted", "not_initiator":
		status = 403
	case "session_missing":
		status = 404
	case "payload_too_large", "too_many_entries":
		status = 413
	case "delivery_busy":
		status = 503
	case "storage":
		status = 500
	}
	fail(w, status, "record_"+code)
}

// recordRequest enforces admin-only discovery and restricts participants to their own device session.
func (s *Server) recordRequest(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	_, op, _ := strings.Cut(r.URL.Path, "/mirror/record/")
	u := current(r)
	switch op {
	case "respond", "checkpoint", "attach", "upload":
	default:
		if u.Role != "admin" {
			fail(w, 403, "admin required")
			return
		}
	}
	d, ok := s.mediaDevice(w, r, false)
	if !ok {
		return
	}
	b := &s.records
	a := recordInput{Session: r.URL.Query().Get("session"), Status: "recording"}
	if r.Method == "POST" {
		u.action = "mirror_record_" + op
		if op == "upload" {
			data, e := io.ReadAll(http.MaxBytesReader(w, r.Body, int64(b.uploadLimit)+4096))
			if e != nil {
				recordFailure(w, "payload_too_large")
				return
			}
			var payload struct {
				Entries []json.RawMessage `json:"entries"`
			}
			if jsonv2.Unmarshal(data, &a) != nil || jsonv2.Unmarshal(a.Timeline, &payload) != nil || payload.Entries == nil {
				recordFailure(w, "invalid_payload")
				return
			}
			a.count = len(payload.Entries)
			if a.count > b.entryLimit {
				recordFailure(w, "too_many_entries")
				return
			}
			if len(a.Timeline) > b.uploadLimit {
				recordFailure(w, "payload_too_large")
				return
			}
		} else if !body(w, r, &a) {
			return
		}
	}
	switch op {
	case "history", "history/export":
		offset, e := strconv.Atoi(r.URL.Query().Get("offset"))
		if e != nil && r.URL.Query().Get("offset") != "" {
			fail(w, 422, "invalid offset")
			return
		}
		result, e := b.history.History(d.ID, a.Session, offset, op != "history")
		if e != nil {
			recordFailure(w, "storage")
			return
		}
		if result == nil {
			recordFailure(w, "session_missing")
			return
		}
		reply(w, 200, result)
		return
	case "delete":
		if e := b.history.Delete(d.ID, a.Session); errors.Is(e, sql.ErrNoRows) {
			recordFailure(w, "window_closed")
			return
		} else if e != nil {
			recordFailure(w, "storage")
			return
		}
		reply(w, 200, M{"ok": true})
		return
	}
	out, code := s.recordAction(d.ID, u, op, a)
	if code != "" {
		recordFailure(w, code)
		return
	}
	reply(w, 200, out)
}

// online filters idle tabs by current device authorization, one terminal per login.
func (s *Server) online(device string, u *request, r *recording, a recordInput) (M, string) {
	b := &s.records
	viewers, terminals := []M{}, []M{}
	seen := map[string]bool{u.Hash: true}
	watching := map[string]bool{}
	accounts := []string{}
	info := func(t *terminal) M { return M{"id": t.id, "username": t.user, "kind": t.kind, "ip": t.ip} }
	for _, t := range b.live {
		if t.device == device && t.connected() && s.canDevice(t.user, device, false) {
			viewers = append(viewers, info(t))
			seen[t.hash] = true
			watching[t.user] = true
		}
	}
	ids := make([]string, 0, len(b.live))
	for id, t := range b.live {
		if t.device == "" && t.connected() {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	notified, delivered := 0, 0
	if a.Client != "" {
		n := len(a.Targets) + len(a.Accounts) + len(a.Terminals)
		if n == 0 || n > b.limit || len(a.Accounts) > 0 && len(a.Terminals) > 0 {
			return nil, "invalid_payload"
		}
		for _, group := range [][]string{a.Targets, a.Accounts, a.Terminals} {
			for _, id := range group {
				if len(id) == 0 || len(id) > 128 {
					return nil, "invalid_payload"
				}
			}
		}
		for _, id := range a.Targets {
			if t := b.live[id]; t.connected() && r.find(id) == nil && s.canDevice(t.user, device, false) && b.invite(r, t) {
				delivered++
			}
		}
	}
	for _, id := range ids {
		t := b.live[id]
		if !s.canDevice(t.user, device, false) {
			continue
		}
		if !watching[t.user] && !slices.Contains(accounts, t.user) {
			accounts = append(accounts, t.user)
		}
		eligible := !seen[t.hash]
		seen[t.hash] = true
		if eligible {
			m := info(t)
			m["pending"] = r != nil && r.reserved["t:"+t.hash]
			terminals = append(terminals, m)
		}
		if a.Client == "" || r.seats() >= b.limit {
			continue
		}
		key := ""
		if eligible && slices.Contains(a.Terminals, id) {
			key = "t:" + t.hash
		}
		if !watching[t.user] && slices.Contains(a.Accounts, t.user) {
			key = "u:" + t.user
		}
		if key != "" && !r.reserved[key] && t.send(M{"type": "record_request", "device_id": r.publicID, "initiator": u.Name, "expires_at": int64(r.expires)}) {
			r.reserved[key] = true
			notified++
		}
	}
	if a.Client != "" {
		return M{"session": r.public(), "delivered": delivered, "notified": notified}, ""
	}
	slices.Sort(accounts)
	return M{"viewers": viewers, "terminals": terminals, "accounts": accounts, "limit": b.limit}, ""
}

// recordAction serializes consent, reconnection and upload accounting independently of the video producer.
func (s *Server) recordAction(device string, u *request, op string, a recordInput) (M, string) {
	b := &s.records
	b.mu.Lock()
	defer b.mu.Unlock()
	now := recordNow()
	b.expire(now)
	var active, recent *recording
	for _, item := range b.sessions {
		if item.device != device {
			continue
		}
		if item.stopped == 0 {
			active = item
		} else if item.deadline > now && (recent == nil || recent.stopped < item.stopped) {
			recent = item
		}
	}
	r := b.sessions[a.Session]
	if r != nil && r.device != device {
		r = nil
	}
	t := b.live[a.Client]
	if !t.connected() || t.hash != u.Hash || t.user != u.Name || t.device != device {
		t = nil
	}
	switch op {
	case "online":
		return s.online(device, u, active, recordInput{})
	case "status":
		out := M{"ok": true, "active": active != nil, "session": nil}
		if active != nil {
			out["session"] = active.public()
		} else if recent != nil {
			out["session"] = recent.public()
		}
		return out, ""
	case "attach":
		if t == nil {
			return nil, "client_required"
		}
		return b.attach(t, a, active, r), ""
	case "start":
		if t == nil {
			return nil, "client_required"
		}
		if active != nil {
			return nil, "session_exists"
		}
		r = &recording{id: storage.Token(18), device: device, publicID: s.db.PublicID(device), owner: t.newParticipant(), selective: a.Selective, created: now, expires: now + float64(b.ttl), reserved: map[string]bool{}}
		r.owner.token = storage.Token(32)
		b.sessions[r.id] = r
		if !r.selective {
			for _, peer := range b.live {
				if peer.device == device && s.canDevice(peer.user, device, false) {
					b.invite(r, peer)
				}
			}
		}
		return M{"ok": true, "session": r.public(), "resume_token": r.owner.token, "invited": len(r.people), "delivered": len(r.people)}, ""
	}
	if r == nil {
		return nil, "session_missing"
	}
	if op == "receive" {
		return b.receive(r, t, a, now)
	}
	if op == "invite" || op == "stop" {
		if r.owner.user != u.Name || r.owner.hash != u.Hash {
			return nil, "not_initiator"
		}
		if op == "invite" {
			if !r.selective || r.stopped != 0 {
				return nil, "session_missing"
			}
			if t == nil || a.Client != r.owner.client {
				return nil, "not_initiator"
			}
			return s.online(device, u, r, a)
		}
		count := 0
		if r.stopped == 0 {
			if r.selective && b.history.Finish(r.id, "") != nil {
				return nil, "storage"
			}
			r.stopped = now
			r.deadline = now + float64(b.grace)
			r.expires = r.deadline + 60
			for _, p := range r.people {
				if p.state == "accepted" {
					if b.live[p.client].send(b.uploadNotice(r, p.client)) {
						count++
					}
					b.live[p.waiter].send(M{"type": "record_resume_stopped", "client_id": p.waiter, "session": r.id, "role": "participant"})
				} else {
					b.live[p.client].send(M{"type": "record_stopped", "session": r.id, "reason": "initiator_stopped"})
				}
			}
		}
		return M{"ok": true, "session": r.public(), "upload_requests": count, "expires_in_ms": max(0, int((r.expires-now)*1000))}, ""
	}
	p := r.find(a.Client)
	if op == "checkpoint" {
		if !r.selective || t == nil || r.stopped != 0 && now >= r.deadline {
			return nil, "not_accepted"
		}
		seat := "owner"
		if r.owner.client != a.Client || r.owner.hash != u.Hash {
			if p == nil || p.hash != u.Hash || p.away || p.state != "accepted" && p.state != "uploaded" {
				return nil, "not_accepted"
			}
			seat = p.seat
		}
		m := storage.Seat{ID: r.id, Device: device, Owner: r.owner.user, Username: u.Name, Seat: seat, Started: r.created, Expires: r.created + float64(b.ttl), Stopped: r.stopped}
		if e := b.history.Append(m, u.ip, a.Stream, a.Status, a.Entries); e == storage.ErrCheckpoint {
			return nil, "invalid_payload"
		} else if e != nil {
			return nil, "storage"
		}
		return M{"ok": true, "saved_at": recordNow()}, ""
	}
	if t == nil || p == nil || p.hash != u.Hash || p.away {
		return nil, "not_invited"
	}
	if op == "respond" {
		if r.stopped != 0 {
			return nil, "already_stopped"
		}
		if a.Accept {
			if (p.state == "left" || p.state == "declined") && r.seats() >= b.limit {
				return nil, "participants_full"
			}
			p.state = "accepted"
			if p.token == "" {
				p.token = storage.Token(32)
			}
		} else {
			if r.selective && (p.state == "accepted" || p.state == "left") {
				if b.history.Finish(r.id, p.seat) != nil {
					return nil, "storage"
				}
				p.state = "left"
			} else {
				p.state = "declined"
			}
			p.token, p.waiter = "", ""
			if len(r.people) > 2*b.limit {
				for i, old := range r.people {
					if old.state == "declined" || old.state == "left" {
						r.people = slices.Delete(r.people, i, i+1)
						b.delta(r, nil, old.client)
						break
					}
				}
			}
		}
		b.delta(r, p)
		out := M{"ok": true, "participant": p.public(), "selective": r.selective}
		if a.Accept {
			out["resume_token"], out["session"] = p.token, r.public()
		}
		return out, ""
	}
	if p.state != "accepted" && p.state != "uploaded" {
		return nil, "not_accepted"
	}
	n := len(a.Timeline)
	digest := storage.Digest(string(a.Timeline))
	if p.upload != nil {
		if p.upload.digest != digest {
			return nil, "already_uploaded"
		}
	} else {
		if r.stopped == 0 || now >= r.deadline {
			return nil, "window_closed"
		}
		if r.bytes+n > 24<<20 || b.bytes+n > 32<<20 {
			return nil, "delivery_busy"
		}
		b.bytes += n
		r.bytes += n
		p.upload = &submission{id: storage.Token(24), size: n, digest: digest, entries: a.count, snapshot: a.Timeline, received: int64(now)}
	}
	up := p.upload
	return M{"ok": true, "upload_id": up.id, "bytes": up.size, "entries": up.entries, "pending": up.snapshot != nil, "delivered": up.snapshot == nil}, ""
}
