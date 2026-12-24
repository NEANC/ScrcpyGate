package api

import (
	"database/sql"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/auth"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/go-chi/chi/v5"
)

var qqNumber = regexp.MustCompile(`^[0-9]{5,15}$`)

type account struct {
	role, qq               string
	enabled, must, visible bool
	expires                sql.NullInt64
}

// expiry parses UTC seconds while keeping explicit null distinct from an omitted field.
func expiry(raw any) (sql.NullInt64, bool) {
	if raw == nil || raw == "" {
		return sql.NullInt64{}, true
	}
	if n, ok := raw.(float64); ok && n == math.Trunc(n) {
		raw = int64(n)
	}
	n, e := strconv.ParseInt(strings.TrimSpace(fmt.Sprint(raw)), 10, 64)
	return sql.NullInt64{Int64: n, Valid: true}, e == nil && n >= 0 && n <= 253402300799
}

// patch applies only supplied account fields and refuses malformed boolean settings.
func (a *account) patch(m M) bool {
	for k, v := range map[string]*bool{"enabled": &a.enabled, "must_change_password": &a.must, "alas_visible": &a.visible} {
		if raw, present := m[k]; present {
			value, ok := raw.(bool)
			if !ok {
				return false
			}
			*v = value
		}
	}
	if v, present := m["role"]; present {
		a.role, _ = v.(string)
	}
	if a.role != "user" && a.role != "admin" {
		return false
	}
	if v, present := m["expires_at"]; present {
		var ok bool
		a.expires, ok = expiry(v)
		if !ok {
			return false
		}
	}
	if v := m["qq"]; v != nil {
		a.qq = strings.TrimSpace(fmt.Sprint(v))
		if a.qq != "" && !qqNumber.MatchString(a.qq) {
			return false
		}
	}
	return true
}

// users handles account changes separately from the public profile and device grants.
func (s *Server) users(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	result := M{"ok": true}
	name := chi.URLParam(r, "username")
	if r.Method == "POST" {
		res, e := s.db.Exec("UPDATE users SET password_reminder_pending=1 WHERE username=?", name)
		if e != nil {
			fail(w, 503, "account unavailable")
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			fail(w, 404, "unknown account")
			return
		}
		u.action = "password_reminder_set"
		reply(w, 200, result)
		return
	}
	if r.Method != "GET" {
		remove := r.Method == "DELETE"
		if remove && name == u.Name {
			fail(w, 403, "cannot delete current administrator")
			return
		}
		var m M
		if !body(w, r, &m) {
			return
		}
		if !remove {
			name, _ = m["username"].(string)
			name = strings.TrimSpace(name)
		}
		if name == "" || name == "." || name == ".." || len([]rune(name)) > 64 || strings.ContainsAny(name, "/\\") || strings.IndexFunc(name, func(c rune) bool { return unicode.IsControl(c) || unicode.IsSpace(c) }) >= 0 {
			fail(w, 400, "invalid username")
			return
		}
		password, isText := m["password"].(string)
		if !remove && m["password"] != nil && !isText {
			fail(w, 400, "invalid password")
			return
		}
		if remove {
			password = ""
		}
		var exists bool
		if s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM users WHERE username=?)", name).Scan(&exists) != nil {
			fail(w, 503, "account unavailable")
			return
		}
		if remove || password != "" && exists {
			currentPassword, _ := m["current_password"].(string)
			if !s.confirm(w, r, currentPassword) {
				return
			}
		}
		hash := ""
		if password != "" {
			if !auth.ValidPassword(name, password, s.cfg.Int("MIN_PASSWORD_LENGTH", 12)) {
				fail(w, 400, "invalid password")
				return
			}
			hash = storage.HashPassword(password)
		}
		names, e := s.userConfigNames(name)
		if e != nil {
			fail(w, 503, "bindings unavailable")
			return
		}
		before, after, status := s.updateAccount(name, m, hash, exists, remove)
		if status != 200 {
			fail(w, status, "invalid account or last permanent administrator")
			return
		}
		u.action = "user_upsert"
		s.gateway.revoke(name)
		if remove || hash != "" || before.role != after.role || before.enabled != after.enabled || before.expires != after.expires || after.must {
			s.live.revoke(name, "")
		}
		if name == "admin" && (remove || hash != "" || after.role != "admin") {
			os.Remove(filepath.Join(s.db.Dir, "initial_admin_password.txt"))
		}
		if remove {
			u.action = "user_delete"
			result["push_cleanup"] = s.syncTemplates(r.Context(), name, names, true)
		} else {
			if name != u.Name {
				changed := []string{}
				if !exists {
					changed = append(changed, "created")
				} else {
					if before.enabled != after.enabled {
						changed = append(changed, "enabled")
					}
					if before.role != after.role {
						changed = append(changed, "role")
					}
					if before.expires != after.expires {
						changed = append(changed, "expires_at")
					}
					if before.visible != after.visible {
						changed = append(changed, "alas_visible")
					}
				}
				if password != "" {
					changed = append(changed, "password")
				}
				if len(changed) > 0 {
					s.notice(name, "account_updated", "info", "/", "", M{"actor": u.Name, "changed": changed})
				}
			}
			if exists && before.qq != after.qq {
				result["push_setup"] = s.syncTemplates(r.Context(), name, names, false)
			}
		}
	}
	rows, e := s.adminUsers()
	if e == nil && r.Method == "GET" {
		e = s.watchHistory(rows)
	}
	if e != nil {
		fail(w, 503, "accounts unavailable")
		return
	}
	result["users"] = rows
	reply(w, 200, result)
}

// updateAccount checks the last enabled permanent administrator inside the writing transaction.
func (s *Server) updateAccount(name string, m M, hash string, exists, remove bool) (account, account, int) {
	before := account{role: "user", enabled: true, visible: true}
	tx, e := s.db.Begin()
	if e != nil {
		return before, before, 503
	}
	defer tx.Rollback()
	e = tx.QueryRow("SELECT role,enabled,must_change_password,alas_visible,expires_at,qq FROM users WHERE username=?", name).Scan(&before.role, &before.enabled, &before.must, &before.visible, &before.expires, &before.qq)
	if e != nil && e != sql.ErrNoRows {
		return before, before, 503
	}
	if exists != (e == nil) {
		return before, before, 409
	}
	after := before
	if remove {
		if !exists {
			return before, after, 404
		}
		_, e = tx.Exec("DELETE FROM users WHERE username=?", name)
	} else {
		if !after.patch(m) || !exists && hash == "" {
			return before, after, 400
		}
		if !exists {
			_, e = tx.Exec("INSERT INTO users(username,role,enabled,must_change_password,alas_visible,expires_at,qq,password_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)", name, after.role, after.enabled, after.must, after.visible, after.expires, after.qq, hash, time.Now().Format(time.DateTime))
		} else {
			_, e = tx.Exec(`UPDATE users SET role=?,enabled=?,must_change_password=?,alas_visible=?,expires_at=?,qq=?,video_mode='normal',
 password_hash=coalesce(nullif(?,''),password_hash),password_reminder_pending=password_reminder_pending OR ? WHERE username=?`, after.role, after.enabled, after.must, after.visible, after.expires, after.qq, hash, hash != "", name)
		}
	}
	if e != nil {
		return before, after, 503
	}
	var recovery bool
	if tx.QueryRow("SELECT EXISTS(SELECT 1 FROM users WHERE enabled=1 AND role='admin' AND expires_at IS NULL)").Scan(&recovery) != nil {
		return before, after, 503
	}
	if !recovery {
		return before, after, 400
	}
	if before.role == "admin" && after.role != "admin" {
		_, e = tx.Exec("DELETE FROM user_devices WHERE username=?", name)
	}
	now := time.Now().Unix()
	revoke := remove || hash != "" || before.role != after.role || !after.enabled || before.expires.Valid && before.expires.Int64 <= now || after.expires.Valid && after.expires.Int64 <= now
	if e == nil && revoke {
		_, e = tx.Exec("DELETE FROM sessions WHERE username=?", name)
	}
	if e == nil && (revoke || after.must) {
		_, e = tx.Exec("DELETE FROM control_locks WHERE username=?", name)
	}
	if e != nil || tx.Commit() != nil {
		return before, after, 503
	}
	return before, after, 200
}
