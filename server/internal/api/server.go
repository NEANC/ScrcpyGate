// Package api connects HTTP and WebSocket handlers to shared authorization and storage.
package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/auth"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/web"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type M = map[string]any
type Server struct {
	*chi.Mux
	db           *storage.Store
	cfg          *config.Config
	events       *audit.Log
	guard        *auth.Guard
	oidc         *oidcLogin
	cookie       string
	root         string
	version      string
	devices      *device.Manager
	mirrors      *mirror.Manager
	leaseMu      [64]sync.Mutex
	frameSlots   chan struct{}
	alasWrite    sync.Mutex
	relayMu      sync.Mutex
	relayWake    chan struct{}
	webUITickets sync.Map
	settingsMu   sync.Mutex
	webDisabled  atomic.Bool
	rds          rdsClient
	alasStatusMu sync.Mutex
	alasStatuses map[string]*alasStatusEntry
	live         hub
	logs         logFiles
	rtcHub       rtc.Hub
}
type requestKey struct{}
type request struct {
	auth.Session
	ip, sid, action, reason string
}

// New assembles routes without starting device monitoring or consuming the notification queue.
func New(db *storage.Store, c *config.Config, events *audit.Log, root string) (*Server, error) {
	g, e := auth.New(db)
	if e != nil {
		return nil, e
	}
	pages, e := web.Load(root, c)
	if e != nil {
		return nil, e
	}
	s := &Server{frameSlots: make(chan struct{}, 2), Mux: chi.NewRouter(), db: db, cfg: c, events: events, guard: g, root: root, version: strings.TrimPrefix(pages.Version, "v"), cookie: "wsid"}
	if c.Bool("SESSION_COOKIE_SECURE", false) || strings.HasPrefix(c.String("PUBLIC_BASE_URL", ""), "https://") {
		s.cookie = "__Host-wsid"
	}
	s.oidc = newOIDC(c)
	var issuer, clientID string
	if s.oidc != nil {
		issuer, clientID = s.oidc.issuer, s.oidc.oauth.ClientID
	}
	if e = g.RevokeStaleOIDC(issuer, clientID); e != nil {
		return nil, e
	}
	s.relayWake = make(chan struct{}, 1)
	s.logs.server = s
	s.live.init()
	s.devices = device.New(db, c, root)
	s.devices.OnChange = s.deviceChange
	s.mirrors = mirror.NewManager(c, s.openCapture)
	s.mirrors.Owner = func(id string) (string, string) {
		l := s.lockInfo(id)
		if l.user != "" && s.canDevice(l.user, id, true) {
			return l.user, l.client
		}
		return "", ""
	}
	s.mirrors.OnStop = func(id string) {
		s.db.Exec("DELETE FROM control_locks WHERE device_id=?", id)
	}
	s.mirrors.OnViewers = func(id string, count int) {
		s.broadcastDevice(id, M{"device_id": s.db.PublicID(id), "viewer_count": count}, "viewer_count")
	}
	s.loadWebDistribution()
	s.Use(s.boundary)
	s.Get("/healthz", func(w http.ResponseWriter, r *http.Request) { reply(w, 200, M{"ok": true}) })
	s.Get("/api/access-status", func(w http.ResponseWriter, r *http.Request) {
		data := M{"ok": true}
		switch mode := r.URL.Query().Get("client"); mode {
		case "probe":
			data["gate"] = 1
			if isRDS(r) {
				w.Header().Set("X-SG-Gate", "1")
			}
		case "1", "route":
			data["gate"] = 1
			if mode == "1" {
				data["site"] = pages.Site(r)
				// Protocol support only. Device and ALAS permissions are checked on each request.
				data["panel"], data["alas_native"], data["rtc"] = false, true, true
			}
			if u := current(r); u.Role == "admin" && u.Active() && !u.MustChange {
				ip, _ := netip.ParseAddr(s.cfg.String("SG_RTC_LAN_IP", ""))
				if ip.Is4() && ip.IsPrivate() && s.allowedHost(ip.String()) {
					data["lan_ip"] = ip.String()
				}
			}
		}
		reply(w, 200, data)
	})
	for _, path := range web.Routes {
		s.Get(path, func(w http.ResponseWriter, r *http.Request) {
			u := current(r)
			pages.Serve(w, r, u.Role, u.CSRF, u.MustChange)
		})
	}
	s.Get("/favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		io.WriteString(w, web.Favicon)
	})
	s.Get("/static/assets/*", web.Asset)
	s.Head("/static/assets/*", web.Asset)
	s.Get("/api/auth/challenge", s.challenge)
	s.Post("/api/auth/login", s.login)
	if s.oidc != nil {
		s.Get("/auth/oidc/callback", func(w http.ResponseWriter, r *http.Request) {
			// The same-origin completion POST receives Strict cookies even after a cross-site redirect.
			w.Header().Set("Referrer-Policy", "no-referrer")
			r.URL.Path = "/login"
			pages.Serve(w, r, "", "", false)
		})
		s.Post("/api/auth/oidc/start", s.oidcStart)
		s.Post("/api/auth/oidc/finish", s.oidcFinish)
	}
	s.Post(relayPath, s.receiveALAS)
	s.Get(webUIPath+"socket", s.webUISocket)
	s.Group(func(r chi.Router) {
		r.Use(s.authorize)
		s.mirrorRoutes(r)
		s.adminReports(r)
		s.accessRoutes(r)
		r.Get("/api/admin/settings", s.siteSettings)
		r.Get("/api/admin/settings/export", s.siteSettings)
		r.Put("/api/admin/settings", s.siteSettings)
		r.Put("/api/admin/settings/web", s.setWebDistribution)
		r.Get("/api/admin/settings/rds", s.rdsSettings)
		r.Put("/api/admin/settings/rds", s.rdsSettings)
		for _, op := range []string{"reset", "import", "maintenance"} {
			r.Post("/api/admin/settings/"+op, s.siteSettings)
		}
		r.Post("/api/admin/alas/auto-bind", s.alasMatches)
		r.Get("/api/admin/alas/config-matches", s.alasMatches)
		r.Get("/api/alas/config-fields", s.nativeView)
		r.Put("/api/alas/config-fields", s.nativeView)
		r.Get("/api/admin/video/runtime", s.runtimeEditor)
		r.Put("/api/admin/video/runtime", s.runtimeEditor)
		r.Get("/api/admin/video/status", s.videoStatus)
		r.Post("/api/admin/video/restart", s.videoStatus)
		r.Post("/api/admin/video/presets", s.preset)
		r.Put("/api/admin/video/presets/{preset_id}", s.preset)
		r.Delete("/api/admin/video/presets/{preset_id}", s.preset)
		r.Post("/api/admin/video/presets/{preset_id}/reset", s.preset)
		r.Get("/api/me", s.me)
		r.Get("/api/admin/users", s.users)
		r.Put("/api/admin/users", s.users)
		r.Delete("/api/admin/users/{username}", s.users)
		r.Post("/api/admin/users/{username}/password-reminder", s.users)
		r.Get("/api/notifications", s.inbox)
		r.Post("/api/notifications/read", s.inbox)
		r.Get("/api/security/sessions", s.loginSessions)
		r.Delete("/api/security/sessions/{session_id}", s.loginSessions)
		r.Post("/api/security/sessions/revoke-others", s.loginSessions)
		r.Get("/api/admin/login-sessions", s.loginSessions)
		r.Delete("/api/admin/login-sessions/{session_id}", s.loginSessions)
		r.Get("/ws/events", s.eventStream)
		r.Get("/api/admin/push", s.push)
		r.Get("/api/admin/push/alas-template", s.pushTemplate)
		r.Put("/api/admin/push/alas-template", s.pushTemplate)
		r.Put("/api/admin/push", s.push)
		r.Post("/api/admin/push/test", s.pushTest)
		r.Get("/api/admin/push/deliveries", s.deliveries)
		r.Post("/api/auth/logout", s.logout)
		r.Post("/logout", s.logout)
		r.Put("/api/account/password", s.password)
		if s.oidc != nil {
			r.Post("/api/account/oidc", s.oidcAccount)
			r.Delete("/api/account/oidc", s.oidcAccount)
		}
		r.Post("/api/account/password-reminder/dismiss", s.dismiss)
		r.Get("/api/admin/alas/relay", s.alasRelay)
		r.Put("/api/admin/alas/relay", s.alasRelay)
		r.Post("/api/admin/alas/check", s.alasCheck)
		r.Get("/api/admin/alas/configs", s.alasCatalog)
		r.Get("/api/admin/alas/menu", s.alasMenu)
		r.Get(webUIPath, s.webUI)
		r.Put("/api/admin/alas", s.alasSettings)
		r.Get("/api/admin/alas", s.alasSettings)
		r.Get("/api/admin/alas/permissions", s.alasPermissions)
		r.Put("/api/admin/alas/permissions", s.alasPermissions)
		r.Get("/api/admin/permissions", s.permissions)
		r.Put("/api/admin/permissions", s.setPermission)
		r.Put("/api/admin/users/{username}/permissions", s.permissionMatrix)
		r.Get("/api/devices", s.listDevices)
		r.Get("/api/workbench/snapshot", s.workbench)
		r.Get("/api/video/preferences", s.quality)
		r.Put("/api/video/preferences", s.quality)
		r.Get("/api/admin/video", s.quality)
		r.Put("/api/admin/video", s.quality)
		r.Get("/api/admin/video/presets", s.quality)
		r.Get("/api/admin/workbench", s.workbenchAdmin)
		r.Put("/api/admin/workbench", s.workbenchAdmin)
		r.Post("/api/admin/workbench/reset", s.workbenchAdmin)
		r.Get("/api/admin/devices", s.listDevices)
		r.Put("/api/admin/devices", s.saveDevice)
		r.Delete("/api/admin/devices/{device_id}", s.removeDevice)
		r.Get("/api/admin/adb/status", s.adbStatus)
		r.Post("/api/admin/devices/{device_id}/adb/reconnect", s.adbStatus)
		r.Post("/api/admin/devices/{device_id}/adb/test", s.adbStatus)
		r.Get("/api/devices/{device_id}/metrics", s.metrics)
		r.Get("/api/alas/configs", s.workbenchAlas)
		r.Get("/api/alas/status", s.workbenchAlas)
		r.Post("/api/alas/toggle", s.workbenchAlas)
		r.Post("/api/admin/alas/toggle", s.workbenchAlas)
		r.Put("/api/admin/alas/guard", s.alasGuardPreference)
		r.Get("/api/admin/login-guard", s.policy)
		r.Put("/api/admin/login-guard", s.policy)
		r.Post("/api/admin/login-guard/unlock", s.policy)
	})
	s.restoreRDS()
	return s, nil
}

// current retrieves identity checked once per HTTP request.
func current(r *http.Request) *request { return r.Context().Value(requestKey{}).(*request) }

// reply serializes one JSON response.
func reply(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}

// fail avoids returning raw SQL, file or transport errors.
func fail(w http.ResponseWriter, code int, detail string) { reply(w, code, M{"detail": detail}) }

// body limits untrusted input and rejects ambiguous JSON properties.
func body(w http.ResponseWriter, r *http.Request, dest any) bool {
	data, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if e != nil || len(data) == 0 || jsonv2.Unmarshal(data, dest) != nil {
		fail(w, 400, "invalid request")
		return false
	}
	return true
}

// containsIP supports both single proxy addresses and explicitly configured networks.
func containsIP(raw string, ip netip.Addr) bool {
	if !ip.IsValid() {
		return false
	}
	for _, entry := range strings.Split(raw, ",") {
		v := strings.TrimSpace(entry)
		if a, e := netip.ParseAddr(v); e == nil && a.Unmap() == ip {
			return true
		}
		if p, e := netip.ParsePrefix(v); e == nil && p.Contains(ip) {
			return true
		}
	}
	return false
}

// source walks the trusted part of the forwarding chain from the right.
func (s *Server) source(r *http.Request) (netip.Addr, bool) {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	ip, _ := netip.ParseAddr(host)
	ip = ip.Unmap()
	nets := s.cfg.String("TRUSTED_PROXY_IPS", "127.0.0.1,::1")
	if !s.cfg.Bool("TRUST_PROXY", false) || !containsIP(nets, ip) {
		for _, h := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP"} {
			if r.Header.Get(h) != "" {
				return ip, false
			}
		}
		return ip, true
	}
	chain := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
	for i := len(chain) - 1; i >= 0; i-- {
		if addr, e := netip.ParseAddr(strings.TrimSpace(chain[i])); e == nil && !containsIP(nets, addr.Unmap()) {
			return addr.Unmap(), true
		}
	}
	return ip, true
}

// boundary applies the same host, origin and ban checks to HTTP and WebSocket handshakes.
func (s *Server) boundary(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.live.begin() {
			fail(w, 503, "shutting down")
			return
		}
		defer s.live.pending.Done()
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.Path == "/healthz" {
			next.ServeHTTP(w, r)
			return
		}
		ip, ok := s.source(r)
		if !ok {
			fail(w, 403, "untrusted proxy")
			return
		}
		host := strings.ToLower(strings.TrimSuffix((&url.URL{Host: r.Host}).Hostname(), "."))
		scheme := "http"
		if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
			scheme = "https"
		}
		requestOrigin := canonicalOrigin(scheme, r.Host)
		if host == "" || !isRDS(r) && !s.allowedHost(host) {
			fail(w, 400, "invalid host")
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			permitted := strings.EqualFold(origin, requestOrigin) || strings.EqualFold(origin, scheme+"://"+r.Host)
			for _, v := range strings.Split(s.cfg.String("ALLOWED_ORIGINS", "")+","+s.cfg.String("PUBLIC_BASE_URL", ""), ",") {
				if strings.EqualFold(origin, strings.TrimRight(strings.TrimSpace(v), "/")) {
					permitted = true
				}
			}
			if !permitted && !(origin == "null" && r.URL.Path == webUIPath+"socket" && r.Method == "GET") {
				fail(w, 403, "invalid origin")
				return
			}
		}
		banned, e := s.db.Banned(ip.String())
		if e != nil {
			fail(w, 503, "access unavailable")
			return
		}
		if banned {
			s.deniedAccess(r, ip.String(), 403, "deny_ban")
			fail(w, 403, "ip_banned")
			return
		}
		if s.webDisabled.Load() && !dataRoute(r) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/static/assets/") {
			next.ServeHTTP(w, r)
			return
		}
		u := &request{ip: ip.String()}
		if cookie, e := r.Cookie(s.cookie); e == nil {
			u.sid = cookie.Value
		}
		u.Session, e = s.guard.Session(u.sid)
		if e != nil {
			fail(w, 503, "session unavailable")
			return
		}
		req := r.WithContext(context.WithValue(r.Context(), requestKey{}, u))
		rw := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		started := time.Now()
		next.ServeHTTP(rw, req)
		if u.Hash != "" && rw.Status() >= 200 && rw.Status() < 400 && r.Method != "HEAD" && r.Method != "OPTIONS" && r.Header.Get("Upgrade") == "" && r.URL.Path != "/favicon.ico" {
			// Only successful browser activity extends idle time, always capped by the absolute deadline.
			idle := s.cfg.Int("SESSION_IDLE_HOURS", 12) * 3600
			_, _ = s.db.Exec(`UPDATE sessions SET last_seen_at=unixepoch(),
        idle_expires_at=min(absolute_expires_at,max(idle_expires_at,unixepoch()+?)),
        expires_at=min(absolute_expires_at,max(idle_expires_at,unixepoch()+?))
        WHERE sid=? AND min(expires_at,idle_expires_at,absolute_expires_at)>unixepoch()
        AND EXISTS(SELECT 1 FROM users u WHERE u.username=sessions.username AND u.enabled=1)`, idle, idle, u.Hash)
		}
		if s.events != nil {
			route := chi.RouteContext(r.Context()).RoutePattern()
			target := ""
			if rw.Status() >= 400 && (u.action == "" || strings.HasPrefix(u.action, "/")) && auditHTTPFailure(r) {
				u.action, u.reason, target = "http_operation", "http_"+strconv.Itoa(rw.Status()), route
			}
			s.events.Write(audit.Event{Target: target, Kind: accessKind(r.URL.Path, r), User: u.Name, Role: u.Role, Action: u.action, Reason: u.reason, IP: u.ip, Agent: clip(r.UserAgent(), 256), Route: route, Method: r.Method, Status: rw.Status(), Duration: time.Since(started).Milliseconds()})
		}
	})
}

// auditHTTPFailure keeps ordinary page reads and static assets out of the business audit.
func auditHTTPFailure(r *http.Request) bool {
	path := r.URL.Path
	if strings.HasPrefix(path, "/static/") || strings.HasPrefix(path, "/healthz") {
		return false
	}
	switch r.Method {
	case "GET", "HEAD", "OPTIONS":
		return strings.HasPrefix(path, "/admin") || strings.HasPrefix(path, "/api/admin") || strings.HasPrefix(path, "/api/alas")
	}
	return true
}

// authorize applies session, forced-password, role and CSRF requirements before any mutation.
func (s *Server) authorize(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u := current(r)
		path := r.URL.Path
		if u.Name == "" {
			// A sandbox navigation to another ALAS app omits the Strict cookie.
			// A blank top-level document can retry same-origin without relaxing cookie policy.
			if path == webUIPath && r.Header.Get("Sec-Fetch-Site") == "cross-site" && r.Header.Get("Sec-Fetch-Mode") == "navigate" {
				w.Header().Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				io.WriteString(w, `<!doctype html><meta http-equiv="refresh" content="0"><title>ALAS</title>`)
				return
			}
			u.action = "authentication"
			fail(w, 401, "login required")
			return
		}
		if u.MustChange && path != "/api/me" && path != "/api/account/password" && path != "/api/auth/logout" && path != "/logout" {
			fail(w, 403, "password_change_required")
			return
		}
		if strings.HasPrefix(path, "/api/admin/") && (u.Role != "admin" || !u.Active()) {
			u.action = "admin_access"
			fail(w, 403, "admin required")
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" {
			csrf := r.Header.Get("X-CSRF-Token")
			if path == "/logout" && csrf == "" {
				r.Body = http.MaxBytesReader(w, r.Body, 8192)
				csrf = r.PostFormValue("csrf_token")
			}
			if csrf == "" || subtle.ConstantTimeCompare([]byte(csrf), []byte(u.CSRF)) != 1 {
				u.action = "csrf_validation"
				fail(w, 400, "csrf failed")
				return
			}
			u.action = chi.RouteContext(r.Context()).RoutePattern()
		}
		next.ServeHTTP(w, r)
	})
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

// downloadReady consumes the small POST body before streaming a response on a closing HTTP/1 connection.
func downloadReady(w http.ResponseWriter, r *http.Request) bool {
	if _, e := io.Copy(io.Discard, http.MaxBytesReader(w, r.Body, 65536)); e != nil {
		fail(w, 413, "invalid download request")
		return false
	}
	return true
}

func (s *Server) allowedHost(host string) bool {
	public, _ := url.Parse(s.cfg.String("PUBLIC_BASE_URL", ""))
	base := ""
	if public != nil {
		base = public.Host
	}
	for _, v := range strings.Split("localhost,127.0.0.1,::1,scrcpygate,web-scrcpy,"+s.cfg.String("ALLOWED_HOSTS", "")+","+base, ",") {
		v = strings.TrimSpace(v)
		if v == host || strings.EqualFold((&url.URL{Host: v}).Hostname(), host) {
			return true
		}
	}
	return false
}
