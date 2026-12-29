package api

import (
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/auth"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// clip bounds header text without cutting a code point.
func clip(text string, n int) string { r := []rune(text); return string(r[:min(n, len(r))]) }

// challenge preserves the cheap login-page status probe and retry hints.
func (s *Server) challenge(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	st := s.guard.Status(u.ip, "")
	w.Header().Set("Pragma", "no-cache")
	if st.Retry > 0 {
		reply(w, 200, M{"challenge": nil, "locked": M{"retry_after_ms": st.Retry * 1000, "failures": st.Failures}})
		return
	}
	if !st.Enabled || !st.Captcha || r.URL.Query().Get("status") == "1" {
		setup, err := s.db.SetupRequired()
		if err != nil {
			fail(w, 503, "login unavailable")
			return
		}
		minimum := s.cfg.Int("MIN_PASSWORD_LENGTH", 12)
		if minimum < 1 || minimum > 256 {
			minimum = 12
		}
		policy := M{
			"challenge": nil, "captcha_enabled": st.Enabled && st.Captcha, "captcha_required": st.Required,
			"setup_required": setup, "min_password_length": minimum,
		}
		if !setup && s.oidc != nil && s.oidc.originMatches(r) {
			policy["oidc"] = s.oidc.mode
		}
		reply(w, 200, policy)
		return
	}
	c, retry, e := s.guard.Issue(u.ip, auth.Normalize(r.URL.Query().Get("user")), st.Failures)
	if e != nil {
		w.Header().Set("Retry-After", "5")
		reply(w, 503, M{"code": "CAPTCHA_UNAVAILABLE", "message": "Verification unavailable"})
		return
	}
	if retry > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(retry/1000+1))
		reply(w, 429, M{"code": "CAPTCHA_ISSUE_RATE_LIMITED", "retry_after_ms": retry})
		return
	}
	reply(w, 200, M{"challenge": c, "captcha_required": st.Required, "expires_in_ms": max(0, c.Expires*1000-time.Now().UnixMilli())})
}

// cookieValue never exposes the raw token through a JSON response.
func (s *Server) cookieValue(w http.ResponseWriter, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: s.cookie, Value: value, MaxAge: age, Path: "/", Secure: s.cookie == "__Host-wsid", HttpOnly: true, SameSite: http.SameSiteStrictMode})
}

// limited reports lockout time using the original Retry-After contract.
func limited(w http.ResponseWriter, retry int) {
	w.Header().Set("Retry-After", strconv.Itoa(retry))
	reply(w, 429, M{"code": "RATE_LIMITED", "locked": true, "message": "登录过于频繁，请稍后重试"})
}

// login validates a required envelope before reserving the expensive password check.
func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	u.action = "login_failed"
	var data struct {
		Username string  `json:"username"`
		Password string  `json:"password"`
		Confirm  *string `json:"confirm_password"`
		Proof    string  `json:"proof"`
		Remember bool    `json:"remember"`
	}
	if !body(w, r, &data) {
		return
	}
	name := strings.TrimSpace(data.Username)
	u.Name = clip(name, 64)
	if name == "" || len([]rune(name)) > 64 || data.Password == "" {
		reply(w, 400, M{"code": "AUTH_INPUT_INVALID", "message": "请输入用户名和密码"})
		return
	}
	if data.Confirm != nil {
		// The request boundary validates Origin when present. Setup must supply it.
		if r.Header.Get("Origin") == "" {
			fail(w, 403, "origin required")
			return
		}
		if name != "admin" || *data.Confirm != data.Password || !auth.ValidPassword(name, data.Password, s.cfg.Int("MIN_PASSWORD_LENGTH", 12)) {
			reply(w, 400, M{"code": "SETUP_INVALID", "message": "请检查管理员密码和确认密码"})
			return
		}
	}
	setup, err := s.db.SetupRequired()
	if err != nil {
		fail(w, 503, "login unavailable")
		return
	}
	if setup != (data.Confirm != nil) {
		reply(w, 409, M{"code": "SETUP_CHANGED", "message": "初始化状态已变化，请刷新页面"})
		return
	}
	st := s.guard.Status(u.ip, name)
	if st.Retry > 0 {
		limited(w, st.Retry)
		return
	}
	if st.Required {
		if data.Proof == "" {
			reply(w, 400, M{"code": "CAPTCHA_REQUIRED", "failures": st.Failures, "message": "请完成人机验证"})
			return
		}
		if why := s.guard.Verify(data.Proof, u.ip, name); why != "ok" {
			u.reason = why
			reply(w, 400, M{"code": "CAPTCHA_INVALID", "reason": why, "message": "验证失败，请重试"})
			return
		}
	}
	reserved, e := s.guard.Reserve(u.ip, name)
	if e != nil {
		fail(w, 503, "login policy unavailable")
		return
	}
	if reserved.Retry > 0 {
		limited(w, reserved.Retry)
		return
	}
	if reserved.Required && !st.Required {
		reply(w, 400, M{"code": "CAPTCHA_REQUIRED", "failures": reserved.Failures})
		return
	}
	if setup {
		created, err := s.db.InitAdmin(data.Password)
		if err != nil {
			fail(w, 503, "setup unavailable")
			return
		}
		if !created {
			reply(w, 409, M{"code": "SETUP_CHANGED", "message": "初始化状态已变化，请刷新页面"})
			return
		}
	}
	sid, age, e := s.guard.Login(s.cfg, name, data.Password, u.ip, clip(r.UserAgent(), 256), clip(r.Header.Get("X-Device-ID"), 64), u.sid, data.Remember)
	if e != nil {
		fail(w, 503, "session unavailable")
		return
	}
	if sid == "" {
		next := s.guard.Status(u.ip, name)
		if next.Retry > 0 {
			limited(w, next.Retry)
			return
		}
		m := M{"code": "AUTH_INVALID", "message": "用户名或密码错误", "captcha_required": next.Required}
		if next.Enabled {
			m["failures"] = next.Failures
			m["lock_after"] = next.Limit
			m["lockout_seconds"] = next.Lock
		}
		reply(w, 401, m)
		return
	}
	if e = s.guard.Success(u.ip, name); e != nil {
		fail(w, 503, "login state unavailable")
		return
	}
	s.finishLogin(w, r, sid, age)
}

// finishLogin checks that the new session survived before publishing a cookie.
func (s *Server) finishLogin(w http.ResponseWriter, r *http.Request, sid string, age int) {
	u := current(r)
	var e error
	u.Session, e = s.guard.Session(sid)
	if e != nil || u.Name == "" {
		fail(w, 401, "session revoked")
		return
	}
	u.action = "login_success"
	s.cookieValue(w, sid, age)
	s.me(w, r)
}

// me returns current account status plus the session's CSRF token.
func (s *Server) me(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	user := u.Public()
	if s.oidc != nil && s.oidc.originMatches(r) {
		var linked bool
		if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM oidc_links WHERE username=?)", u.Name).Scan(&linked); err != nil {
			fail(w, 503, "account unavailable")
			return
		}
		user["oidc_enabled"], user["oidc_linked"] = true, linked
	}
	reply(w, 200, M{"user": user, "csrf_token": u.CSRF})
}

// logout revokes the stored session before clearing the cookie.
func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if _, e := s.db.Exec("DELETE FROM sessions WHERE sid=?", u.Hash); e != nil {
		fail(w, 503, "logout failed")
		return
	}
	s.live.revoke(u.Name, u.Hash)
	s.cookieValue(w, "", -1)
	u.action = "logout"
	if r.URL.Path == "/logout" {
		path := "/login"
		if s.oidc != nil {
			path += "?local=1"
		}
		http.Redirect(w, r, path, 302)
		return
	}
	reply(w, 200, M{"ok": true})
}

// policy serves the login guard settings and administrative unlock operation.
func (s *Server) policy(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		var m M
		if !body(w, r, &m) {
			return
		}
		if r.Method == "POST" {
			key, _ := m["key"].(string)
			removed, e := s.guard.Unlock(key)
			if e != nil {
				fail(w, 400, "invalid key")
				return
			}
			reply(w, 200, M{"ok": true, "cleared": removed, "snapshot": s.guard.Snapshot()})
			return
		}
		if e := s.guard.Save(m); e != nil {
			fail(w, 400, "invalid login policy")
			return
		}
	}
	reply(w, 200, s.guard.Snapshot())
}

// password rotates the caller's session after a successful change.
func (s *Server) password(w http.ResponseWriter, r *http.Request) {
	var m map[string]string
	if !body(w, r, &m) {
		return
	}
	if m["new_password"] != m["confirm_password"] {
		fail(w, 400, "passwords mismatch")
		return
	}
	u := current(r)
	sid, n, e := s.guard.Change(u.Session, m["current_password"], m["new_password"], s.cfg.Int("MIN_PASSWORD_LENGTH", 12))
	if e != nil {
		fail(w, 400, "password change failed")
		return
	}
	s.live.revoke(u.Name, "")
	s.cookieValue(w, sid, 0)
	reply(w, 200, M{"ok": true, "other_sessions_removed": n})
}

// dismiss clears the non-blocking reminder for the signed-in account.
func (s *Server) dismiss(w http.ResponseWriter, r *http.Request) {
	if _, e := s.db.Exec("UPDATE users SET password_reminder_pending=0 WHERE username=?", current(r).Name); e != nil {
		fail(w, 503, "update failed")
		return
	}
	reply(w, 200, M{"ok": true})
}
