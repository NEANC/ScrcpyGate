package api

import (
	"net/http"
	"slices"
	"strings"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/auth"
)

// originMatches restricts OIDC to the configured callback origin, including local recovery deployments.
func (o *oidcLogin) originMatches(r *http.Request) bool {
	return strings.EqualFold(canonicalOrigin("https", r.Host), o.base) &&
		(r.Method == "GET" || strings.EqualFold(r.Header.Get("Origin"), o.base))
}

// oidcStart never upgrades a password session to a binding or takes over initial setup.
func (s *Server) oidcStart(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if !s.oidc.originMatches(r) {
		fail(w, 403, "invalid origin")
		return
	}
	setup, err := s.db.SetupRequired()
	if err != nil {
		fail(w, 503, "login unavailable")
		return
	}
	if setup || u.Name != "" {
		fail(w, 409, "use local account settings")
		return
	}
	if st := s.guard.Status(u.ip, ""); st.Retry > 0 {
		limited(w, st.Retry)
		return
	}
	s.oidc.begin(w, r)
}

// oidcAccount requires password confirmation and the normal mutation CSRF check for both changes.
func (s *Server) oidcAccount(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if !s.oidc.originMatches(r) || !u.Active() {
		fail(w, 403, "account unavailable")
		return
	}
	var input struct {
		Password string `json:"current_password"`
	}
	if !body(w, r, &input) || !s.confirm(w, r, input.Password) {
		return
	}
	if r.Method == "POST" {
		u.action = "" // Only the verified callback creates a binding.
		s.oidc.begin(w, r)
		return
	}
	u.action = "account_oidc_unlink"
	revoked, err := s.unlinkOIDC(u.Session)
	if err != nil {
		fail(w, 503, "unlink failed")
		return
	}
	for _, hash := range revoked {
		s.live.revoke(u.Name, hash)
	}
	loggedOut := slices.Contains(revoked, u.Hash)
	if loggedOut {
		s.cookieValue(w, "", -1)
	}
	reply(w, 200, M{"signed_out": loggedOut})
}

// unlinkOIDC revokes only sessions using this binding, leaving password sessions intact.
func (s *Server) unlinkOIDC(u auth.Session) ([]string, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err = tx.Exec("DELETE FROM oidc_links WHERE username=?", u.Name); err != nil {
		return nil, err
	}
	rows, err := tx.Query("DELETE FROM sessions WHERE username=? AND sid IN (SELECT sid FROM oidc_sessions) RETURNING sid", u.Name)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var revoked []string
	for rows.Next() {
		var hash string
		if err = rows.Scan(&hash); err != nil {
			return nil, err
		}
		revoked = append(revoked, hash)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	return revoked, tx.Commit()
}

// oidcFinish accepts only a verified subject and the same browser and local session as at start.
func (s *Server) oidcFinish(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	u.action, u.reason = "login_failed", "oidc"
	if !s.oidc.originMatches(r) {
		fail(w, 403, "invalid origin")
		return
	}
	var input struct {
		Code  string `json:"code"`
		State string `json:"state"`
		Iss   string `json:"iss"`
	}
	if !body(w, r, &input) {
		return
	}
	id, ok := s.oidc.exchange(w, r, input.Code, input.State, input.Iss)
	if !ok {
		if u.Name != "" {
			u.action = "account_oidc_link"
			reply(w, 400, M{"code": "OIDC_LINK_FAILED"})
			return
		}
		fail(w, 400, "OIDC authentication failed")
		return
	}
	if u.Name != "" {
		u.action = "account_oidc_link"
		res, err := s.db.Exec(`INSERT INTO oidc_links(username,issuer,subject)
			SELECT username,?,? FROM sessions JOIN users USING(username)
			WHERE sid=? AND username=? AND min(sessions.expires_at,idle_expires_at,absolute_expires_at)>unixepoch()
			AND enabled=1 AND must_change_password=0 AND (users.expires_at IS NULL OR users.expires_at>unixepoch())
			ON CONFLICT DO NOTHING`, id.Issuer, id.Subject, u.Hash, u.Name)
		if err != nil {
			reply(w, 503, M{"code": "OIDC_LINK_FAILED"})
			return
		}
		if n, _ := res.RowsAffected(); n != 1 {
			reply(w, 409, M{"code": "OIDC_LINK_FAILED"})
			return
		}
		reply(w, 200, M{"linked": true})
		return
	}
	sid, err := s.guard.LoginOIDC(s.cfg, id, u.ip, clip(r.UserAgent(), 256), clip(r.Header.Get("X-Device-ID"), 64))
	if err != nil {
		fail(w, 503, "login unavailable")
		return
	}
	if sid == "" {
		reply(w, 403, M{"code": "OIDC_ACCOUNT_UNAVAILABLE"})
		return
	}
	s.finishLogin(w, r, sid, 0)
}
