package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"net/http"
	"strings"
	"time"
)

// exitGuard stores the per-user opt-in independently of the global expiry policy.
func (s *Server) exitGuard(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if !u.Active() {
		fail(w, 403, "account expired")
		return
	}
	var enabled bool
	if r.Method == "PUT" {
		var p M
		if !body(w, r, &p) {
			return
		}
		switch p["enabled"] {
		case true, "true", "1":
			enabled = true
		case false, "false", "0":
		default:
			fail(w, 400, "invalid exit guard flag")
			return
		}
		if _, e := s.db.Exec(`INSERT INTO user_alas_preferences(username,restart_on_exit,updated_at) VALUES(?,?,unixepoch())
 ON CONFLICT(username) DO UPDATE SET restart_on_exit=excluded.restart_on_exit,updated_at=excluded.updated_at`, u.Name, enabled); e != nil {
			fail(w, 503, "preferences unavailable")
			return
		}
		u.action = "alas_settings"
	} else if s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM user_alas_preferences WHERE username=? AND restart_on_exit=1)", u.Name).Scan(&enabled) != nil {
		fail(w, 503, "preferences unavailable")
		return
	}
	reply(w, 200, M{"ok": true, "enabled": enabled, "grace_seconds": 60})
}

// offline checks page presence while the caller holds the hub lock.
func (h *hub) offline(user string) bool {
	for p := range h.pages {
		if p.device == "" && p.user == user {
			return false
		}
	}
	return true
}

// dueExits consumes one pending check per last-page disconnect.
func (h *hub) dueExits(now time.Time) []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var users []string
	for name, last := range h.lastExit {
		if now.Sub(last) >= 10*time.Minute {
			delete(h.lastExit, name)
		}
	}
	for name, due := range h.exits {
		if due.After(now) {
			continue
		}
		delete(h.exits, name)
		if _, recent := h.lastExit[name]; !recent && h.offline(name) {
			users = append(users, name)
			h.lastExit[name] = now
		}
	}
	return users
}

// runExits discards stale restart requests when a page reconnects or permissions change.
func (s *Server) runExits(ctx context.Context, now time.Time) {
	for _, user := range s.live.dueExits(now) {
		if ctx.Err() != nil {
			return
		}
		v, e := s.runtimeSettings()
		if e != nil || !v.enabled || v.token == "" {
			continue
		}
		names, e := s.userConfigNames(user)
		if e != nil {
			continue
		}
		for _, name := range names {
			var initialDevice string
			if s.db.QueryRow("SELECT coalesce(device_id,'') FROM user_alas_configs WHERE username=? AND config_name=?", user, name).Scan(&initialDevice) != nil {
				continue
			}
			permitted := func() bool {
				current, e := s.runtimeSettings()
				if e != nil || !current.enabled || current.client != v.client || ctx.Err() != nil {
					return false
				}
				var ok bool
				e = s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM user_alas_preferences g JOIN users u USING(username) JOIN user_alas_configs b USING(username)
 WHERE u.username=? AND b.config_name=? AND coalesce(b.device_id,'')=? AND g.restart_on_exit=1 AND u.must_change_password=0
 AND u.enabled=1 AND (u.expires_at IS NULL OR u.expires_at>unixepoch()) AND (u.role='admin' OR (b.can_run=1 AND b.device_id IS NOT NULL)))`, user, name, initialDevice).Scan(&ok)
				if e != nil || !ok || initialDevice != "" && !s.canDevice(user, initialDevice, false) {
					return false
				}
				s.live.mu.Lock()
				defer s.live.mu.Unlock()
				return !s.live.closing && s.live.offline(user) && s.live.exits[user].IsZero()
			}
			if !permitted() {
				continue
			}
			switch v.runtimeStatus(ctx, name)["status"] {
			case "idle", "stopped", "error":
				if v.control(ctx, "restart", name, permitted)["ok"] == true {
					s.guardEvent(user, name, "alas_exit_restart")
				}
			}
		}
	}
}

// guardEvent records completed automation without exposing Runtime credentials or config contents.
func (s *Server) guardEvent(user, name, action string) {
	if s.events != nil {
		s.events.Write(audit.Event{User: user, Action: action, Target: name, Status: 200, Method: "SYSTEM"})
	}
}

// enforceExpiry requires an inactive, explicitly bound owner and no eligible co-runner.
func (s *Server) enforceExpiry(ctx context.Context) {
	if s.db.Setting("stop_alas_on_expiry", "false") != "true" {
		return
	}
	v, e := s.runtimeSettings()
	if e != nil || !v.enabled || v.token == "" {
		return
	}
	rows, e := s.db.Query(`SELECT b.username,b.config_name,u.enabled,u.expires_at FROM user_alas_configs b JOIN users u USING(username)
 WHERE (u.enabled=0 OR u.expires_at<=unixepoch()) AND (u.role='admin' OR b.can_run=1) ORDER BY b.config_name`)
	if e != nil {
		return
	}
	type owner struct {
		user, name string
		enabled    bool
		expires    *int64
	}
	var items []owner
	for rows.Next() {
		var o owner
		if rows.Scan(&o.user, &o.name, &o.enabled, &o.expires) != nil {
			rows.Close()
			return
		}
		items = append(items, o)
	}
	rows.Close()
	if rows.Err() != nil {
		return
	}
	seen := map[string]bool{}
	for _, o := range items {
		if ctx.Err() != nil {
			return
		}
		name := alas.Name(o.name)
		key := strings.ToLower(name)
		if name == "" || seen[key] {
			continue
		}
		permitted := func() bool {
			current, e := s.runtimeSettings()
			if e != nil || !current.enabled || current.client != v.client || ctx.Err() != nil {
				return false
			}
			var ok bool
			e = s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM users u JOIN user_alas_configs b USING(username)
 WHERE u.username=? AND b.config_name=? AND u.enabled=? AND u.expires_at IS ? AND (u.enabled=0 OR u.expires_at<=unixepoch())
 AND (u.role='admin' OR b.can_run=1) AND EXISTS(SELECT 1 FROM settings WHERE key='stop_alas_on_expiry' AND value='true')
 AND NOT EXISTS(SELECT 1 FROM user_alas_configs p JOIN users a USING(username) WHERE p.config_key IN (?,?) AND a.username<>u.username
 AND a.enabled=1 AND a.must_change_password=0 AND (a.expires_at IS NULL OR a.expires_at>unixepoch())
 AND (a.role='admin' OR (p.can_run=1 AND EXISTS(SELECT 1 FROM user_devices g JOIN devices d ON d.id=g.device_id
 WHERE g.username=a.username AND g.device_id=p.device_id AND g.can_view=1 AND d.enabled=1)))))`, o.user, o.name, o.enabled, o.expires, key, key+".json").Scan(&ok)
			return e == nil && ok
		}
		if !permitted() {
			continue
		}
		seen[key] = true
		result := v.runtimeStatus(ctx, name)
		if result["ok"] != true {
			continue
		}
		switch result["status"] {
		case "stopped", "idle", "error", "disabled", "disconnected", "unknown", "":
			continue
		}
		if v.control(ctx, "stop", name, permitted)["ok"] == true {
			s.guardEvent(o.user, name, "alas_expiry_stop")
		}
	}
}

// MonitorALAS runs the two opt-in policies independently of ADB, streaming and push workers.
func (s *Server) MonitorALAS(ctx context.Context) {
	done := make(chan struct{})
	go func() { defer close(done); s.monitorHealth(ctx) }()
	defer func() { <-done }()
	expiry := time.NewTicker(time.Minute)
	defer expiry.Stop()
	exits := time.NewTicker(time.Second)
	defer exits.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-expiry.C:
			s.enforceExpiry(ctx)
		case now := <-exits.C:
			s.runExits(ctx, now)
		}
	}
}
