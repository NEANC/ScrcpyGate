package api

import (
	"database/sql"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"hash/maphash"
	"net/http"
	"path"
	"regexp"
	"strings"
	"sync"
	"time"
)

type controlLock struct {
	user, client      string
	acquired, expires int64
}

var leaseSeed = maphash.MakeSeed()

// deviceMutex orders takeovers with pending input but never holds a database transaction during I/O.
func (s *Server) deviceMutex(id string) *sync.Mutex {
	return &s.leaseMu[maphash.String(leaseSeed, id)%uint64(len(s.leaseMu))]
}

// public excludes the private client identifier from broadcasts.
func (l controlLock) public(id string) any {
	if l.user == "" {
		return nil
	}
	return M{"username": l.user, "device_id": id, "acquired_at": l.acquired, "expires_at": l.expires}
}

// readLock ignores expired leases and distinguishes an empty slot from a failed read.
func readLock(db interface{ QueryRow(string, ...any) *sql.Row }, id string) (controlLock, error) {
	var l controlLock
	e := db.QueryRow("SELECT username,client_id,acquired_at,expires_at FROM control_locks WHERE device_id=? AND expires_at>unixepoch()", id).Scan(&l.user, &l.client, &l.acquired, &l.expires)
	if e == sql.ErrNoRows {
		e = nil
	}
	return l, e
}

// lockInfo is read-only and never extends the lease.
func (s *Server) lockInfo(id string) controlLock { l, _ := readLock(s.db, id); return l }

// announceLock sends a fresh lock snapshot after the acquiring transaction has committed.
func (s *Server) announceLock(id string) {
	pub := s.db.PublicID(id)
	s.broadcastDevice(id, M{"device_id": pub, "lock": s.lockInfo(id).public(pub)}, "control_lock")
}

// lease allows a client to upgrade its own HTTP reservation, but keepalive can never acquire a new lease.
func (s *Server) lease(id, user, client, op string, onlyFree bool, data []byte) M {
	if data != nil && !mirror.ValidControl(data) {
		return M{"type": "error", "error": "invalid control payload"}
	}
	mu := s.deviceMutex(id)
	mu.Lock()
	defer mu.Unlock()
	now := time.Now().Unix()
	result := func(ok bool, l controlLock) M {
		return M{"type": "control_lock", "ok": ok, "lock": l.public(s.db.PublicID(id)), "owner": l.user, "expires_at": l.expires}
	}
	if data != nil {
		session := s.mirrors.Session(id)
		if session == nil {
			return result(false, s.lockInfo(id))
		}
		var denied M
		authorized := false
		err := session.Send(data, func() bool {
			l, e := readLock(s.db, id)
			if e != nil || l.user != user || l.client != client || !s.canDevice(user, id, true) {
				denied = result(false, l)
				return false
			}
			if l.expires-now < 60 {
				res, e := s.db.Exec("UPDATE control_locks SET expires_at=unixepoch()+90 WHERE device_id=? AND username=? AND client_id=? AND expires_at>unixepoch()", id, user, client)
				if e != nil {
					return false
				}
				if n, _ := res.RowsAffected(); n != 1 {
					return false
				}
			}
			authorized = true
			return true
		})
		if denied != nil {
			return denied
		}
		// A delivery failure is not a lease revocation. Never retry an input
		// that the device may already have processed.
		if err != nil && authorized {
			return M{"type": "input_error", "error": "control unavailable"}
		}
		if err != nil {
			return M{"type": "error", "error": "control unavailable"}
		}
		return nil
	}
	tx, e := s.db.Begin()
	if e != nil {
		return result(false, controlLock{})
	}
	defer tx.Rollback()
	if !deviceAllowed(tx, user, id, true) {
		return result(false, controlLock{})
	}
	l, e := readLock(tx, id)
	if e != nil {
		return result(false, controlLock{})
	}
	previous := l.client
	same := l.user == user && previous == client
	upgrade := l.user == user && l.client == "http" && client != "http"
	if op == "keepalive" && !same || l.user != "" && (onlyFree || op != "takeover" && !same && !upgrade) {
		return result(false, l)
	}
	if l.user == "" || op == "takeover" {
		l.acquired = now
	}
	l.user = user
	l.client = client
	l.expires = now + 90
	if _, e = tx.Exec("INSERT OR REPLACE INTO control_locks(device_id,username,client_id,acquired_at,expires_at) VALUES(?,?,?,?,?)", id, user, client, l.acquired, l.expires); e != nil || tx.Commit() != nil {
		return result(false, controlLock{})
	}
	if !same {
		s.releaseTouches(id)
		if previous != "" && previous != "http" {
			s.live.notifyTakeover(id, previous)
		}
	}
	return result(true, l)
}

// notifyTakeover wakes just the former control socket, even for two tabs of the same user.
func (h *hub) notifyTakeover(id, client string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for p, active := range h.pages {
		if active && p.device == id && p.controlClient == client {
			select {
			case p.notices <- M{"type": "control_released", "reason": "takeover"}:
			default:
			}
			return
		}
	}
}

// releaseTouches runs under the device mutex, after the lease transaction has ended.
func (s *Server) releaseTouches(id string) {
	if session := s.mirrors.Session(id); session != nil {
		session.ReleaseTouches()
	}
}

// release cannot remove another connection's newer grant during a delayed disconnect.
func (s *Server) release(id, user, client string, force bool) bool {
	mu := s.deviceMutex(id)
	mu.Lock()
	res, e := s.db.Exec("DELETE FROM control_locks WHERE device_id=? AND (? OR expires_at<=unixepoch() OR (username=? AND client_id=?))", id, force, user, client)
	if e != nil {
		mu.Unlock()
		return false
	}
	n, _ := res.RowsAffected()
	free := n > 0
	if n == 0 {
		// Permission revocation can delete the row before the socket closes.
		l, err := readLock(s.db, id)
		free = err == nil && l.user == ""
	}
	if free {
		s.releaseTouches(id)
	}
	mu.Unlock()
	if n > 0 {
		s.announceLock(id)
	}
	return free
}

// controlRequest uses the HTTP identity until the controlling WebSocket upgrades it.
func (s *Server) controlRequest(w http.ResponseWriter, r *http.Request) {
	op := path.Base(r.URL.Path)
	d, ok := s.mediaDevice(w, r, op != "release")
	if !ok {
		return
	}
	u := current(r)
	u.action = "control_" + op
	if op == "release" {
		reply(w, 200, M{"ok": s.release(d.ID, u.Name, "http", u.Role == "admin")})
		return
	}
	var p struct {
		Force bool `json:"force"`
		Only  bool `json:"only_if_free"`
	}
	if r.ContentLength != 0 && !body(w, r, &p) {
		return
	}
	if u.Role == "admin" && p.Force {
		op = "takeover"
	}
	m := s.lease(d.ID, u.Name, "http", op, p.Only, nil)
	if m["ok"] == true {
		s.announceLock(d.ID)
	}
	reply(w, 200, m)
}

var focusPackage = regexp.MustCompile(`(?:^|\s)([\w.]+)/`)
var touchPackage = regexp.MustCompile(`^com\.(bilibili\.azurlane|YoStar(EN|JP)\.AzurLane|hkmanjuu\.azurlane\.gp(\.mc)?|tencent\.tmgp\.bilibili\.blhx|yiwu\.blhx\.yx15|bilibili\.blhx\.(huawei|honor|mi|baidu|qihoo|nearme\.gamecenter|vivo|mz|dl|lenovo|uc|mzw|m4399|bilibiliMove))$`)

// touchWheel considers only the foremost activity, including an explicit null foreground.
func touchWheel(dump string) bool {
	for _, marker := range []string{"mCurrentFocus", "mFocusedApp"} {
		for line := range strings.SplitSeq(dump, "\n") {
			k, v, _ := strings.Cut(line, "=")
			if strings.TrimSpace(k) == marker {
				matched := focusPackage.FindStringSubmatch(v)
				return len(matched) == 2 && touchPackage.MatchString(matched[1])
			}
		}
	}
	return false
}

// wheelMode discloses only the gesture mode to the current controller.
func (s *Server) wheelMode(w http.ResponseWriter, r *http.Request) {
	d, ok := s.mediaDevice(w, r, true)
	if !ok {
		return
	}
	if s.lockInfo(d.ID).user != current(r).Name {
		fail(w, 403, "device denied")
		return
	}
	if session := s.mirrors.Session(d.ID); session != nil {
		if _, _, source := session.Bridge(); source == "framebus" {
			reply(w, 200, M{"touch": true})
			return
		}
	}
	dump, e := s.devices.ADB.Command(r.Context(), d.Address, time.Second, "shell", "dumpsys window | grep -E 'mCurrentFocus=|mFocusedApp='")
	reply(w, 200, M{"touch": e == nil && touchWheel(dump)})
}
