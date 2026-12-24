package api

import (
	"database/sql"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/go-chi/chi/v5"
	"net/http"
	"strings"
)

// confirm requires the current password and an active, unchanged session for sensitive writes.
func (s *Server) confirm(w http.ResponseWriter, r *http.Request, password string) bool {
	u := current(r)
	if password == "" {
		fail(w, 400, "current password required")
		return false
	}
	st, e := s.guard.Reserve(u.ip, u.Name)
	if e != nil {
		fail(w, 503, "login policy unavailable")
		return false
	}
	if st.Retry > 0 {
		limited(w, st.Retry)
		return false
	}
	var stored string
	if s.db.QueryRow("SELECT password_hash FROM users WHERE username=?", u.Name).Scan(&stored) != nil || !storage.CheckPassword(password, stored) {
		u.action = "password_check_failed"
		u.reason = "current_password_invalid"
		fail(w, 403, "incorrect current password")
		return false
	}
	if s.guard.Success(u.ip, u.Name) != nil {
		fail(w, 503, "login policy unavailable")
		return false
	}
	active, e := s.guard.Session(u.sid)
	if e != nil || active.Name != u.Name || active.Role != u.Role {
		fail(w, 401, "login required")
		return false
	}
	return true
}

// loginSessions shares the redacted session projection between self-service and administrators.
func (s *Server) loginSessions(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	admin := strings.HasPrefix(r.URL.Path, "/api/admin/")
	if r.Method == "DELETE" {
		id := chi.URLParam(r, "session_id")
		var owner string
		e := s.db.QueryRow("DELETE FROM sessions WHERE sid=? AND (? OR username=?) RETURNING username", id, admin, u.Name).Scan(&owner)
		if e == sql.ErrNoRows {
			fail(w, 404, "session not found")
			return
		}
		if e != nil {
			fail(w, 503, "session unavailable")
			return
		}
		s.live.revoke(owner, id)
		u.action = "login_session_revoked"
		if admin {
			reply(w, 200, M{"ok": true, "username": owner})
			return
		}
		if id == u.Hash {
			s.cookieValue(w, "", -1)
		}
		reply(w, 200, M{"ok": true, "current": id == u.Hash})
		return
	}
	if r.Method == "POST" {
		var p struct {
			Password string `json:"current_password"`
		}
		if !body(w, r, &p) || !s.confirm(w, r, p.Password) {
			return
		}
		rows, e := s.db.Query("DELETE FROM sessions WHERE username=? AND sid<>? AND EXISTS(SELECT 1 FROM sessions WHERE sid=? AND username=?) RETURNING sid", u.Name, u.Hash, u.Hash, u.Name)
		if e != nil {
			fail(w, 503, "session unavailable")
			return
		}
		defer rows.Close()
		n := 0
		for rows.Next() {
			var id string
			if rows.Scan(&id) != nil {
				fail(w, 503, "session unavailable")
				return
			}
			s.live.revoke(u.Name, id)
			n++
		}
		if rows.Err() != nil {
			fail(w, 503, "session unavailable")
			return
		}
		u.action = "login_session_revoked"
		reply(w, 200, M{"ok": true, "removed": n})
		return
	}
	rows, e := s.db.Query(`SELECT s.sid,s.username,u.role,u.enabled,s.created_at,coalesce(s.last_seen_at,s.created_at),s.expires_at,s.idle_expires_at,s.absolute_expires_at,
 coalesce(s.client_ip,''),coalesce(s.user_agent,''),coalesce(s.device_id,'') FROM sessions s JOIN users u USING(username)
 WHERE ? OR s.username=? ORDER BY s.created_at DESC,s.rowid DESC LIMIT ?`, admin, u.Name, min(500, max(1, s.cfg.Int("SESSION_LIST_LIMIT", 200))))
	if e != nil {
		fail(w, 503, "session unavailable")
		return
	}
	defer rows.Close()
	items := []M{}
	for rows.Next() {
		var id, user, role, ip, agent, device string
		var enabled bool
		var created, seen, expires, idle, absolute int64
		if rows.Scan(&id, &user, &role, &enabled, &created, &seen, &expires, &idle, &absolute, &ip, &agent, &device) != nil {
			fail(w, 503, "session unavailable")
			return
		}
		items = append(items, M{"id": id, "username": user, "role": role, "account_enabled": enabled, "created_at": created, "last_seen_at": seen, "expires_at": expires, "idle_expires_at": idle, "absolute_expires_at": absolute, "client_ip": ip, "user_agent": agent, "device_id": device, "current": id == u.Hash})
	}
	if rows.Err() != nil {
		fail(w, 503, "session unavailable")
		return
	}
	reply(w, 200, M{"sessions": items, "total": len(items), "max_per_user": s.cfg.Int("MAX_SESSIONS_PER_USER", 5)})
}
