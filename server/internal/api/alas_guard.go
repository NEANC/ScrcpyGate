package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"net/http"
	"strings"
	"time"
)

// confirmedALASFailure accepts only scheduler states that explicitly report a failed task.
func confirmedALASFailure(state string) bool {
	switch strings.ToLower(state) {
	case "error", "crashed", "failed", "startup_failed":
		return true
	default:
		return false
	}
}

// armALASGuard records that this named instance was confirmed running under this account.
func (s *Server) armALASGuard(v alasSettingsSnapshot, name, owner string) {
	_, _ = s.db.Exec(`INSERT INTO alas_instance_guards(config_key,config_name,client_key,owner,enabled,attempts,next_attempt_at,updated_at)
SELECT lower(?),?,?,?,1,0,0,unixepoch()
 WHERE NOT EXISTS(SELECT 1 FROM device_alas_configs WHERE config_key=?)
 OR EXISTS(SELECT 1 FROM user_alas_configs WHERE config_key=?)
 ON CONFLICT(config_key) DO UPDATE SET config_name=excluded.config_name,client_key=excluded.client_key,owner=excluded.owner,enabled=1,attempts=0,next_attempt_at=0,updated_at=unixepoch()
WHERE alas_instance_guards.client_key!=excluded.client_key`, name, name, alasClientFingerprint(v), owner, strings.ToLower(name), strings.ToLower(name))
}

// armRunningALASGuard records a running instance only when an active account may run it.
func (s *Server) armRunningALASGuard(v alasSettingsSnapshot, name string) {
	var owner string
	if s.db.QueryRow(`SELECT u.username FROM users u WHERE u.enabled=1 AND u.must_change_password=0 AND (u.expires_at IS NULL OR u.expires_at>unixepoch())
AND (u.role='admin' OR EXISTS(SELECT 1 FROM user_alas_configs b WHERE b.username=u.username AND b.config_key IN (lower(?),lower(?)) AND b.can_run=1
AND (b.device_id IS NULL OR EXISTS(SELECT 1 FROM user_devices g JOIN devices d ON d.id=g.device_id WHERE g.username=u.username AND g.device_id=b.device_id AND g.can_view=1 AND d.enabled=1))))
ORDER BY CASE WHEN u.role='admin' THEN 0 ELSE 1 END,u.username LIMIT 1`, name, name+".json").Scan(&owner) == nil {
		s.armALASGuard(v, name, owner)
	}
}

// setALASGuard stores the administrator's durable per-instance recovery preference.
func (s *Server) setALASGuard(v alasSettingsSnapshot, name, owner string, enabled bool) error {
	flag := 0
	if enabled {
		flag = 1
	}
	_, err := s.db.Exec(`INSERT INTO alas_instance_guards(config_key,config_name,client_key,owner,enabled,attempts,next_attempt_at,updated_at)
VALUES(lower(?),?,?,?,?,0,0,unixepoch()) ON CONFLICT(config_key) DO UPDATE SET config_name=excluded.config_name,client_key=excluded.client_key,owner=excluded.owner,enabled=excluded.enabled,attempts=0,next_attempt_at=0,updated_at=unixepoch()`, name, name, alasClientFingerprint(v), owner, flag)
	return err
}

// alasGuardEnabled reports whether an instance has an active guard for this ALAS connection.
func (s *Server) alasGuardEnabled(v alasSettingsSnapshot, name string) bool {
	var enabled bool
	if s.db.QueryRow("SELECT enabled=1 FROM alas_instance_guards WHERE config_key=lower(?) AND client_key=?", name, alasClientFingerprint(v)).Scan(&enabled) != nil {
		return false
	}
	return enabled
}

// clearALASGuard removes recovery state after an explicit ALAS stop succeeds.
func (s *Server) clearALASGuard(v alasSettingsSnapshot, name string) {
	_, _ = s.db.Exec("DELETE FROM alas_instance_guards WHERE config_key=lower(?) AND client_key=? AND enabled=1", name, alasClientFingerprint(v))
}

// alasGuardPreference lets administrators enable or disable recovery for one instance.
func (s *Server) alasGuardPreference(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if !u.Active() || u.Role != "admin" {
		fail(w, 403, "administrator required")
		return
	}
	var p struct {
		Config  string `json:"config"`
		Enabled *bool  `json:"enabled"`
	}
	if !body(w, r, &p) {
		return
	}
	name := alas.Name(p.Config)
	if name == "" || p.Enabled == nil {
		fail(w, 400, "config and enabled are required")
		return
	}
	v, err := s.alasSettingsSnapshot()
	if err != nil || !v.enabled {
		fail(w, 503, "ALAS unavailable")
		return
	}
	if err = s.setALASGuard(v, name, u.Name, *p.Enabled); err != nil {
		fail(w, 503, "guard preference unavailable")
		return
	}
	u.action = "alas_guard_preference"
	reply(w, 200, M{"ok": true, "config": name, "guard_enabled": *p.Enabled})
}

// guardOwnerAllowed rechecks the saved account's current ability to run this instance.
func (s *Server) guardOwnerAllowed(ctx context.Context, v alasSettingsSnapshot, name, owner string) bool {
	current, err := s.alasSettingsSnapshot()
	if err != nil || !current.enabled || current.client != v.client || ctx.Err() != nil {
		return false
	}
	var allowed bool
	err = s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM users u WHERE u.username=? AND u.enabled=1 AND u.must_change_password=0
AND (u.expires_at IS NULL OR u.expires_at>unixepoch()) AND (u.role='admin' OR EXISTS(
SELECT 1 FROM user_alas_configs b WHERE b.username=u.username AND b.config_key IN (lower(?),lower(?)) AND b.can_run=1
AND (b.device_id IS NULL OR EXISTS(SELECT 1 FROM user_devices g JOIN devices d ON d.id=g.device_id
WHERE g.username=u.username AND g.device_id=b.device_id AND g.can_view=1 AND d.enabled=1)))))`, owner, name, name+".json").Scan(&allowed)
	return err == nil && allowed
}

// recoverALASGuard applies bounded retries to explicit scheduler failures.
func (s *Server) recoverALASGuard(ctx context.Context, v alasSettingsSnapshot, name, state string) bool {
	if !confirmedALASFailure(state) || ctx.Err() != nil {
		return false
	}
	var owner string
	var attempts int
	var next int64
	if s.db.QueryRow("SELECT owner,attempts,next_attempt_at FROM alas_instance_guards WHERE config_key=lower(?) AND client_key=? AND enabled=1", name, alasClientFingerprint(v)).Scan(&owner, &attempts, &next) != nil || owner == "" || attempts >= 3 || time.Now().Unix() < next {
		return false
	}
	if !s.guardOwnerAllowed(ctx, v, name, owner) {
		return false
	}
	backoff := []int64{30, 120, 600}[attempts]
	res, err := s.db.Exec(`UPDATE alas_instance_guards SET attempts=attempts+1,next_attempt_at=unixepoch()+?,enabled=CASE WHEN attempts+1>=3 THEN 0 ELSE enabled END,updated_at=unixepoch()
WHERE config_key=lower(?) AND client_key=? AND owner=? AND enabled=1 AND attempts=? AND next_attempt_at<=unixepoch()`, backoff, name, alasClientFingerprint(v), owner, attempts)
	if err != nil {
		return false
	}
	if changed, _ := res.RowsAffected(); changed != 1 {
		return false
	}
	allowed := func() bool {
		return s.guardOwnerAllowed(ctx, v, name, owner)
	}
	if v.control(ctx, "restart", name, allowed)["ok"] == true {
		s.invalidateAlasStatus(v, name)
		s.guardEvent(owner, name, "alas_guard_restart")
		return true
	}
	if s.events != nil {
		s.events.Write(audit.Event{User: owner, Action: "alas_guard_restart_failed", Target: name, Status: 502, Method: "SYSTEM", Reason: "restart_failed"})
	}
	var admin string
	if s.db.QueryRow("SELECT username FROM users WHERE role='admin' AND enabled=1 ORDER BY username LIMIT 1").Scan(&admin) == nil {
		s.notice(admin, "alas_guard_failed", "warning", "/", "alas_guard_failed:"+strings.ToLower(name), M{"config": name})
	}
	return false
}

// checkALASGuards checks only persisted active guards and recovers explicit scheduler failures.
func (s *Server) checkALASGuards(ctx context.Context, v alasSettingsSnapshot) {
	var names []string
	rows, err := s.db.Query("SELECT config_name FROM alas_instance_guards WHERE client_key=? AND enabled=1", alasClientFingerprint(v))
	if err != nil {
		return
	}
	for rows.Next() {
		var name string
		if rows.Scan(&name) != nil {
			rows.Close()
			return
		}
		names = append(names, name)
	}
	if rows.Err() != nil {
		rows.Close()
		return
	}
	rows.Close()
	for _, name := range names {
		if ctx.Err() != nil {
			return
		}
		status := s.cachedAlasStatus(ctx, v, name)
		state, _ := status["status"].(string)
		s.recoverALASGuard(ctx, v, name, state)
	}
}
