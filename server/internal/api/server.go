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
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type M = map[string]any
type Server struct {
	*chi.Mux
	db         *storage.Store
	cfg        *config.Config
	events     *audit.Log
	guard      *auth.Guard
	cookie     string
	root       string
	version    string
	devices    *device.Manager
	mirrors    *mirror.Manager
	leaseMu    [64]sync.Mutex
	alasWrite  sync.Mutex
	settingsMu sync.Mutex
	live       hub
	records    recordBook
	logs       logFiles
	geoMu      sync.Mutex
	geoCtx     context.Context
	geoCancel  context.CancelFunc
	geoRunning atomic.Bool
	geoBytes   atomic.Int64
	geoSize    atomic.Int64
	geoUpdated atomic.Int64
	gateway    gateway
	rtcHub     rtc.Hub
}
type requestKey struct{}
type request struct {
	auth.Session
	panel                   *handoff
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
	s := &Server{Mux: chi.NewRouter(), db: db, cfg: c, events: events, guard: g, root: root, version: strings.TrimPrefix(pages.Version, "v"), cookie: "wsid"}
	if c.Bool("SESSION_COOKIE_SECURE", false) || strings.HasPrefix(c.String("PUBLIC_BASE_URL", ""), "https://") {
		s.cookie = "__Host-wsid"
	}
	if e := s.gateway.init(c.String("ALAS_EMBED_ORIGIN", ""), c.String("PUBLIC_BASE_URL", "")); e != nil {
		return nil, e
	}
	if e := s.repairWatches(); e != nil {
		return nil, e
	}
	s.pruneWatches(time.Now())
	if e := s.initRecords(); e != nil {
		return nil, e
	}
	s.geoCtx, s.geoCancel = context.WithCancel(context.Background())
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
		s.records.streamStopped(id)
		s.db.Exec("DELETE FROM control_locks WHERE device_id=?", id)
	}
	s.Use(s.boundary)
	for _, path := range []string{"/healthz", "/api/access-status", "/alas/access-status"} {
		s.Get(path, func(w http.ResponseWriter, r *http.Request) { reply(w, 200, M{"ok": true}) })
	}
	for path := range pages.Routes {
		s.Get(path, func(w http.ResponseWriter, r *http.Request) {
			u := current(r)
			pages.Serve(w, r, u.Role, u.CSRF, u.MustChange, u.Active() && rtc.TurnEnabled(c, u.ip))
		})
	}
	s.Get("/favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		io.WriteString(w, pages.Favicon)
	})
	for _, prefix := range []string{"/static/", "/shared/", "/css/", "/vendor/"} {
		s.Get(prefix+"*", s.asset)
		s.Head(prefix+"*", s.asset)
	}
	s.Get("/alas/gateway", s.gatewayExchange)
	s.Get("/alas/gateway/", s.gatewayExchange)
	s.Get("/api/auth/challenge", s.challenge)
	s.Post("/api/auth/login", s.login)
	s.Group(func(r chi.Router) {
		r.Use(s.authorize)
		s.mirrorRoutes(r)
		s.adminReports(r)
		s.accessRoutes(r)
		r.Get("/api/admin/settings", s.siteSettings)
		r.Get("/api/admin/settings/export", s.siteSettings)
		r.Put("/api/admin/settings", s.siteSettings)
		for _, op := range []string{"reset", "import", "maintenance", "restart"} {
			r.Post("/api/admin/settings/"+op, s.siteSettings)
		}
		for _, op := range []string{"credentials", "schedule", "downloads"} {
			r.Put("/api/admin/geo/"+op, s.geoManage)
		}
		r.Delete("/api/admin/geo/credentials", s.geoManage)
		r.Post("/api/admin/geo/check", s.geoCheck)
		r.Post("/api/admin/geo/upload", s.geoFiles)
		r.Delete("/api/admin/geo/databases/{edition}", s.geoFiles)
		r.Get("/api/admin/geo/status", s.geoRequest)
		r.Get("/api/admin/geo/simulate", s.geoRequest)
		r.Post("/api/admin/geo/preview", s.geoRequest)
		r.Post("/api/admin/alas/auto-bind", s.alasMatches)
		r.Get("/api/admin/alas/config-matches", s.alasMatches)
		r.Get("/api/alas/config-fields", s.configFields)
		r.Put("/api/alas/config-fields", s.configFields)
		r.Post("/api/alas/config-fields/validate", s.configFields)
		r.Get("/api/admin/video/runtime", s.runtimeEditor)
		r.Put("/api/admin/video/runtime", s.runtimeEditor)
		r.Get("/api/admin/video/status", s.videoStatus)
		r.Post("/api/admin/video/restart", s.videoStatus)
		r.Post("/api/admin/video/presets", s.preset)
		r.Put("/api/admin/video/presets/{preset_id}", s.preset)
		r.Delete("/api/admin/video/presets/{preset_id}", s.preset)
		r.Post("/api/admin/video/presets/{preset_id}/reset", s.preset)
		for _, route := range []string{"/alas/embed", "/alas/embed/"} {
			r.Get(route, s.panelPage)
		}
		for _, route := range []string{"/alas/embed/proxy", "/alas/embed/proxy/*"} {
			r.Get(route, s.panelProxy)
			r.Head(route, s.panelProxy)
			for _, method := range []string{"OPTIONS", "POST", "PUT", "PATCH", "DELETE"} {
				r.MethodFunc(method, route, s.panelProxy)
			}
		}
		for _, route := range []string{"/api/admin/alas/features", "/api/admin/alas/visibility"} {
			r.Get(route, s.panelCatalog)
			r.Put(route, s.panelCatalog)
		}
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
		r.Post("/api/account/password-reminder/dismiss", s.dismiss)
		r.Post("/api/admin/alas/runtime-package", s.runtimePackage)
		r.Get("/api/admin/alas/setup", s.alasSetup)
		r.Post("/api/admin/alas/setup", s.alasSetup)
		r.Post("/api/admin/alas/check", s.alasCheck)
		r.Get("/api/admin/alas/configs", s.alasCatalog)
		r.Get("/api/admin/alas/config", s.alasConfig)
		r.Put("/api/admin/alas/config", s.alasConfig)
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
		r.Get("/api/alas/exit-guard", s.exitGuard)
		r.Put("/api/alas/exit-guard", s.exitGuard)
		r.Post("/api/alas/toggle", s.workbenchAlas)
		r.Post("/api/admin/alas/toggle", s.workbenchAlas)
		r.Get("/api/admin/login-guard", s.policy)
		r.Put("/api/admin/login-guard", s.policy)
		r.Post("/api/admin/login-guard/unlock", s.policy)
	})
	return s, nil
}

// asset never serves a directory listing or a raw page outside its authenticated handler.
func (s *Server) asset(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/static"), "/")
	if !filepath.IsLocal(name) || strings.ContainsAny(name, "\\:") || strings.HasPrefix(name, "pages/") || strings.HasPrefix(name, "pow-extension/") {
		http.NotFound(w, r)
		return
	}
	path := filepath.Join(s.root, "static", filepath.FromSlash(name))
	info, e := os.Stat(path)
	if e != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	if r.URL.Query().Get("v") != "" {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	http.ServeFile(w, r, path)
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

// boundary applies the same host, origin, ban and geo checks to HTTP and WebSocket handshakes.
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
		public, _ := url.Parse(s.cfg.String("PUBLIC_BASE_URL", ""))
		base := ""
		if public != nil {
			base = public.Host
		}
		host := strings.ToLower(strings.TrimSuffix((&url.URL{Host: r.Host}).Hostname(), "."))
		scheme := "http"
		if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
			scheme = "https"
		}
		requestOrigin := canonicalOrigin(scheme, r.Host)
		isGateway := s.gateway.host != "" && strings.TrimPrefix(requestOrigin, scheme+"://") == s.gateway.host
		allowed := isGateway
		for _, v := range strings.Split("localhost,127.0.0.1,::1,scrcpygate,web-scrcpy,"+s.cfg.String("ALLOWED_HOSTS", "")+","+base, ",") {
			v = strings.TrimSpace(v)
			if v == host || strings.EqualFold((&url.URL{Host: v}).Hostname(), host) {
				allowed = true
				break
			}
		}
		if !allowed || host == "" {
			fail(w, 400, "invalid host")
			return
		}
		proxy := r.URL.Path == "/alas/embed/proxy" || strings.HasPrefix(r.URL.Path, "/alas/embed/proxy/")
		exchange := r.URL.Path == "/alas/gateway" || r.URL.Path == "/alas/gateway/"
		if isGateway && (requestOrigin != s.gateway.origin || !proxy && !exchange && r.URL.Path != "/alas/access-status") || !isGateway && (exchange || proxy && s.gateway.origin != "") {
			http.NotFound(w, r)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if !isGateway && strings.EqualFold(origin, s.gateway.origin) {
				fail(w, 403, "invalid origin")
				return
			}
			if isGateway && !strings.EqualFold(origin, s.gateway.origin) {
				fail(w, 403, "invalid gateway origin")
				return
			}
			permitted := strings.EqualFold(origin, requestOrigin) || strings.EqualFold(origin, scheme+"://"+r.Host)
			for _, v := range strings.Split(s.cfg.String("ALLOWED_ORIGINS", "")+","+s.cfg.String("PUBLIC_BASE_URL", ""), ",") {
				if strings.EqualFold(origin, strings.TrimRight(strings.TrimSpace(v), "/")) {
					permitted = true
				}
			}
			if !permitted {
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
		status, country, decision := s.geoDecision(ip)
		if status != 0 {
			s.deniedAccess(r, ip.String(), status, map[bool]string{true: "db_unavailable", false: "deny_geo"}[status == 503])
			fail(w, status, "geo_access_denied")
			return
		}
		if strings.HasPrefix(r.URL.Path, "/static/") || strings.HasPrefix(r.URL.Path, "/shared/") || strings.HasPrefix(r.URL.Path, "/css/") || strings.HasPrefix(r.URL.Path, "/vendor/") {
			next.ServeHTTP(w, r)
			return
		}
		u := &request{ip: ip.String()}
		if isGateway {
			if proxy && !s.gatewayLogin(r, u) {
				fail(w, 401, "invalid gateway context")
				return
			}
		} else {
			if cookie, e := r.Cookie(s.cookie); e == nil {
				u.sid = cookie.Value
			}
			u.Session, e = s.guard.Session(u.sid)
		}
		if e != nil {
			fail(w, 503, "session unavailable")
			return
		}
		req := r.WithContext(context.WithValue(r.Context(), requestKey{}, u))
		rw := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		started := time.Now()
		next.ServeHTTP(rw, req)
		if !isGateway && u.Hash != "" && rw.Status() >= 200 && rw.Status() < 400 && r.Method != "HEAD" && r.Method != "OPTIONS" && r.Header.Get("Upgrade") == "" && r.URL.Path != "/favicon.ico" {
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
			s.events.Write(audit.Event{Target: target, Decision: decision, Country: country, Kind: accessKind(r.URL.Path, r), User: u.Name, Role: u.Role, Action: u.action, Reason: u.reason, IP: u.ip, Agent: clip(r.UserAgent(), 256), Route: route, Method: r.Method, Status: rw.Status(), Duration: time.Since(started).Milliseconds()})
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
		return strings.HasPrefix(path, "/admin") || strings.HasPrefix(path, "/api/admin") || strings.HasPrefix(path, "/api/alas") || strings.HasPrefix(path, "/alas/embed")
	}
	return true
}

// authorize applies session, forced-password, role and CSRF requirements before any mutation.
func (s *Server) authorize(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u := current(r)
		path := r.URL.Path
		if u.Name == "" {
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
		if r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" && u.panel != nil {
			if !strings.EqualFold(r.Header.Get("Origin"), s.gateway.origin) {
				fail(w, 403, "invalid gateway origin")
				return
			}
			u.action = "alas_embed_request"
		} else if r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" {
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
