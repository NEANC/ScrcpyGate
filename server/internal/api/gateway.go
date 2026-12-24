package api

import (
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

type handoff struct {
	hash, user, role, device, name, context string
	expires                                 time.Time
}
type gateway struct {
	origin, host    string
	mu              sync.Mutex
	tickets, logins map[string]handoff
}

// canonicalOrigin treats default ports and case variants as the same browser origin.
func canonicalOrigin(scheme, authority string) string {
	u := url.URL{Host: authority}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	port := u.Port()
	if port != "" && !(scheme == "http" && port == "80" || scheme == "https" && port == "443") {
		host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return scheme + "://" + host
}

// init checks the full origin before enabling any exchange endpoint.
func (g *gateway) init(raw, primary string) error {
	if raw == "" {
		return nil
	}
	u, e := url.Parse(raw)
	if e != nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "https" && u.Scheme != "http") || u.RawQuery != "" || u.Fragment != "" || u.Path != "/" && u.Path != "" || u.Port() == "0" || u.ForceQuery {
		return errors.New("invalid ALAS_EMBED_ORIGIN")
	}
	g.origin = canonicalOrigin(u.Scheme, u.Host)
	g.host = strings.TrimPrefix(g.origin, u.Scheme+"://")
	if base, err := url.Parse(primary); err == nil && canonicalOrigin(base.Scheme, base.Host) == g.origin {
		return errors.New("ALAS gateway must have a separate origin")
	}
	g.tickets = map[string]handoff{}
	g.logins = map[string]handoff{}
	return nil
}

// exchange stores only digests of random ticket and cookie secrets, with a bounded lifetime.
func (g *gateway) exchange(v handoff, ticket bool) string {
	m := g.logins
	ttl := 12 * time.Hour
	if ticket {
		m = g.tickets
		ttl = time.Minute
	}
	now := time.Now()
	v.expires = now.Add(ttl)
	secret := storage.Token(32)
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(m) >= 4096 {
		for key, record := range m {
			if !record.expires.After(now) {
				delete(m, key)
			}
		}
		if len(m) >= 4096 {
			return ""
		}
	}
	m[storage.Digest(secret)] = v
	return secret
}

// lookup consumes a single-use handoff even when the original account has since expired.
func (g *gateway) lookup(secret string, ticket bool) (handoff, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	m := g.logins
	if ticket {
		m = g.tickets
	}
	key := storage.Digest(secret)
	v, ok := m[key]
	if ticket || !time.Now().Before(v.expires) {
		delete(m, key)
	}
	return v, ok && time.Now().Before(v.expires)
}

// revoke invalidates tickets as well as previously exchanged per-tab credentials.
func (g *gateway) revoke(user string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, m := range []map[string]handoff{g.tickets, g.logins} {
		for k, v := range m {
			if v.user == user {
				delete(m, k)
			}
		}
	}
}

// restoreGateway rechecks the source session and role on every gateway request.
func (s *Server) restoreGateway(u *request, v handoff) bool {
	login, e := s.guard.SessionHash(v.hash)
	if e != nil || !login.Active() || login.MustChange || login.Name != v.user || login.Role != v.role {
		return false
	}
	u.Session = login
	u.panel = &v
	return true
}

// gatewayLogin requires the private cookie corresponding to the public tab selector.
func (s *Server) gatewayLogin(r *http.Request, u *request) bool {
	ctx := r.URL.Query().Get("sg_ctx")
	if ctx == "" || len(ctx) > 64 {
		return false
	}
	cookie, e := r.Cookie("scrcpygate_alas_sid_" + ctx)
	if e != nil {
		return false
	}
	v, ok := s.gateway.lookup(cookie.Value, false)
	return ok && v.context == ctx && s.restoreGateway(u, v)
}

// gatewayExchange redirects immediately to a URL without the handoff secret.
func (s *Server) gatewayExchange(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	record, ok := s.gateway.lookup(r.URL.Query().Get("ticket"), true)
	u := current(r)
	if !ok || !s.restoreGateway(u, record) {
		fail(w, 401, "invalid or expired ticket")
		return
	}
	a, ok := s.panelAccess(u, record.device, record.name)
	if !ok || a.Name != record.name {
		fail(w, 403, "configuration denied")
		return
	}
	record.context = storage.Token(16)
	value := s.gateway.exchange(record, false)
	if value == "" {
		fail(w, 503, "gateway busy")
		return
	}
	secure := strings.HasPrefix(s.gateway.origin, "https://")
	same := http.SameSiteLaxMode
	if secure {
		same = http.SameSiteNoneMode
	}
	http.SetCookie(w, &http.Cookie{Name: "scrcpygate_alas_sid_" + record.context, Value: value, MaxAge: 43200, Path: "/", Secure: secure, HttpOnly: true, SameSite: same})
	q := url.Values{"config": {a.Name}, "sg_ctx": {record.context}}
	if a.Device != "" {
		q.Set("device_id", a.Device)
	}
	http.Redirect(w, r, "/alas/embed/proxy/?"+q.Encode(), http.StatusSeeOther)
}
