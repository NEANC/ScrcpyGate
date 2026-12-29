package api

import (
	"context"
	"database/sql"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"net/http"
	"strings"
	"sync"
	"time"
)

// canDevice checks current grants independently of a cached page or a previously opened socket.
func (s *Server) canDevice(user, id string, control bool) bool {
	return deviceAllowed(s.db, user, id, control)
}

// deviceAllowed also runs inside the transaction that assigns the control lease.
func deviceAllowed(db interface{ QueryRow(string, ...any) *sql.Row }, user, id string, control bool) bool {
	var ok bool
	e := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM users u JOIN devices d ON d.id=? LEFT JOIN user_devices p ON p.username=u.username AND p.device_id=d.id
 WHERE u.username=? AND d.enabled=1 AND u.enabled=1 AND (u.expires_at IS NULL OR u.expires_at>unixepoch()) AND u.must_change_password=0
 AND (u.role='admin' OR (p.can_view=1 AND (?=0 OR p.can_control=1))))`, id, user, control).Scan(&ok)
	return e == nil && ok
}

// configStatuses keeps a bounded pool and overall deadline for the administrator overview.
func (s *Server) configStatuses(ctx context.Context, v alasSettingsSnapshot, selected M, groups ...[]string) []M {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	var names []string
	seen := map[string]bool{}
	for _, group := range groups {
		for _, name := range group {
			if !seen[name] {
				seen[name] = true
				names = append(names, name)
			}
		}
	}
	out := make([]M, len(names))
	jobs := make(chan int, len(names))
	for i := range names {
		jobs <- i
	}
	close(jobs)
	var wg sync.WaitGroup
	for range min(len(names), 4) {
		wg.Go(func() {
			for i := range jobs {
				if names[i] == selected["config"] {
					out[i] = M{"config": names[i], "status": selected["status"], "task": selected["task"], "ok": selected["ok"], "checked_at": selected["checked_at"]}
				} else if ctx.Err() == nil {
					out[i] = s.cachedAlasStatus(ctx, v, names[i])
				} else {
					// A shared overview deadline says nothing about this instance's connectivity.
					out[i] = M{"config": names[i], "status": "unknown", "task": "", "ok": false}
				}
				if out[i]["status"] == "running" {
					s.armRunningALASGuard(v, names[i])
				}
				out[i]["guard_enabled"] = s.alasGuardEnabled(v, names[i])
			}
		})
	}
	wg.Wait()
	return out
}

// chooseBinding selects only from accessible rows. Global administrator fallback is explicit.
func (s *Server) chooseBinding(u *request, device, name string) (assignment, bool) {
	rows, e := s.assignments(u, device)
	if e != nil {
		return assignment{}, false
	}
	for _, a := range rows {
		if name == "" || strings.EqualFold(name, a.Name) {
			return a, true
		}
	}
	if u.Role == "admin" {
		if name == "" {
			name = alas.Name(s.db.Setting("alas_current_config", "alas"))
		}
		return assignment{Name: name, Device: s.db.PublicID(device), Run: true, Edit: true, Default: true}, name != ""
	}
	return assignment{}, false
}

// workbenchAlas implements workbench status, configuration selection and explicit task actions.
func (s *Server) workbenchAlas(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if !u.Active() {
		fail(w, 403, "account expired")
		return
	}
	name := r.URL.Query().Get("config")
	ref := r.URL.Query().Get("device_id")
	action := ""
	if r.Method == "POST" {
		var p struct {
			Config string `json:"config"`
			Name   string `json:"config_name"`
			Action string `json:"action"`
			Device string `json:"device_id"`
		}
		if !body(w, r, &p) {
			return
		}
		name = p.Name
		if name == "" {
			name = p.Config
		}
		if strings.HasPrefix(r.URL.Path, "/api/admin/") && name == "" {
			fail(w, 400, "configuration name required")
			return
		}
		ref = p.Device
		action = strings.ToLower(strings.TrimSpace(p.Action))
		switch action {
		case "":
			action = "toggle"
		case "toggle", "start", "stop", "restart":
		default:
			fail(w, 400, "invalid ALAS action")
			return
		}
	}
	if name != "" {
		name = alas.Name(name)
		if name == "" {
			fail(w, 400, "invalid configuration name")
			return
		}
	}
	device := ""
	if ref != "" {
		var e error
		device, e = s.db.ResolveDevice(ref)
		if e != nil {
			fail(w, 404, "device not found")
			return
		}
		if !s.canDevice(u.Name, device, false) {
			fail(w, 403, "device denied")
			return
		}
	}
	v, e := s.alasSettingsSnapshot()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	if strings.HasSuffix(r.URL.Path, "/configs") {
		rows, e := s.assignments(u, device)
		if e != nil {
			fail(w, 503, "permissions unavailable")
			return
		}
		if u.Role == "admin" && len(rows) == 0 {
			var names []string
			if device != "" {
				names, _ = v.activeClient().Discover(r.Context())
			}
			if len(names) == 0 {
				names = []string{v.name}
			}
			for i, n := range names {
				rows = append(rows, assignment{Name: n, Device: s.db.PublicID(device), Run: true, Edit: true, Default: i == 0})
			}
		}
		def := ""
		for _, a := range rows {
			if a.Default || len(rows) == 1 {
				def = a.Name
				break
			}
		}
		reply(w, 200, M{"configs": rows, "default_config": def})
		return
	}
	a, ok := s.chooseBinding(u, device, name)
	if !ok {
		if action != "" || name != "" {
			fail(w, 403, "configuration not bound")
			return
		}
		reply(w, 200, M{"ok": false, "status": "unbound", "config": "", "configured": false, "task": "", "can_run": false, "can_edit": false})
		return
	}
	if action == "" {
		if r.URL.Query().Get("refresh") == "1" {
			s.invalidateAlasStatus(v, a.Name)
		}
		status := s.cachedAlasStatus(r.Context(), v, a.Name)
		if status["status"] == "running" && a.Run {
			s.armALASGuard(v, a.Name, u.Name)
		}
		status["guard_enabled"] = s.alasGuardEnabled(v, a.Name)
		status["can_run"] = a.Run
		status["can_edit"] = a.Edit
		reply(w, 200, status)
		return
	}
	if !a.Run {
		fail(w, 403, "run permission required")
		return
	}
	u.action = "alas_toggle"
	allowed := func() bool {
		latest, e := s.guard.Session(u.sid)
		if e != nil || !latest.Active() || latest.MustChange || latest.Role != u.Role {
			return false
		}
		dest, e := s.alasSettingsSnapshot()
		if e != nil || !dest.enabled || dest.client != v.client {
			return false
		}
		fresh, ok := s.chooseBinding(u, device, a.Name)
		return ok && fresh.Run && fresh.Device == a.Device && fresh.Name == a.Name
	}
	result := v.control(r.Context(), action, a.Name, allowed)
	if result["ok"] == true {
		s.invalidateAlasStatus(v, a.Name)
		status := v.alasStatus(r.Context(), a.Name)
		if status["status"] == "running" {
			s.armALASGuard(v, a.Name, u.Name)
		} else if result["action"] == "stop" {
			s.clearALASGuard(v, a.Name)
			s.wakeRelay()
		}
		status["guard_enabled"] = s.alasGuardEnabled(v, a.Name)
		status["can_run"] = a.Run
		status["can_edit"] = a.Edit
		result["alas"] = status
	} else {
		u.reason = "alas_operation_failed"
	}
	reply(w, 200, result)
}

// control checks authorization again between remote requests, including restart.
func (v alasSettingsSnapshot) control(ctx context.Context, action, name string, allowed func() bool) M {
	failure := func(code int) M {
		return M{"ok": false, "status_code": code, "error": "ALAS operation failed", "config": name}
	}
	if action == "toggle" {
		state := v.alasStatus(ctx, name)
		switch state["status"] {
		case "running":
			action = "stop"
		case "idle", "stopped", "error":
			action = "start"
		default:
			return failure(502)
		}
	}
	if err := v.activeClient().Control(ctx, name, action, allowed); err != nil {
		if err == alas.ErrDenied {
			return failure(403)
		}
		return failure(502)
	}
	return M{"ok": true, "config": name, "action": action}
}
