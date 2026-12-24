package api

import (
	"bytes"
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/coder/websocket"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
)

// panelCatalog exposes the same fixed hidden feature lists used for proxy filtering.
func (s *Server) panelCatalog(w http.ResponseWriter, r *http.Request) {
	if r.Method == "PUT" {
		fail(w, 409, "ALAS hidden entries are fixed")
		return
	}
	reply(w, 200, alas.FeatureCatalog(strings.HasSuffix(r.URL.Path, "/visibility")))
}

// panelAccess pins ordinary accounts to a valid device assignment and an active login.
func (s *Server) panelAccess(u *request, id, name string) (assignment, bool) {
	if !u.Active() || u.MustChange || id != "" && !s.canDevice(u.Name, id, false) {
		return assignment{}, false
	}
	a, ok := s.chooseBinding(u, id, name)
	return a, ok && a.Name != "" && (u.Role == "admin" || a.Device != "")
}

// panelSelection rejects duplicate selectors and prevents a gateway tab from moving to a different binding.
func (s *Server) panelSelection(w http.ResponseWriter, r *http.Request, shell, static bool) (*alas.Panel, string) {
	u := current(r)
	q, e := url.ParseQuery(r.URL.RawQuery)
	if e != nil {
		fail(w, 400, "invalid query")
		return nil, ""
	}
	name, ref := "", ""
	for k, vals := range q {
		switch strings.ToLower(k) {
		case "config", "config_name", "name":
			if len(vals) != 1 || name != "" || alas.Name(vals[0]) == "" {
				fail(w, 400, "invalid configuration")
				return nil, ""
			}
			name = alas.Name(vals[0])
		case "device_id":
			if len(vals) != 1 || k != "device_id" || vals[0] == "" {
				fail(w, 400, "invalid device")
				return nil, ""
			}
			ref = vals[0]
		case "sg_ctx", "scrcpygate_context":
			if u.panel == nil || len(vals) != 1 || k != "sg_ctx" || vals[0] != u.panel.context {
				fail(w, 403, "invalid panel context")
				return nil, ""
			}
		}
	}
	id, ctx := "", ""
	if ref != "" {
		id, e = s.db.ResolveDevice(ref)
		if e != nil {
			fail(w, 403, "device denied")
			return nil, ""
		}
	}
	if v := u.panel; v != nil {
		if id != "" && id != v.device || name != "" && name != v.name {
			fail(w, 403, "invalid panel selection")
			return nil, ""
		}
		id, name, ctx = v.device, v.name, v.context
	}
	if id == "" && !shell && !static && u.Role != "admin" {
		fail(w, 403, "missing device")
		return nil, ""
	}
	a, ok := s.panelAccess(u, id, name)
	if !ok {
		fail(w, 403, "configuration denied")
		return nil, ""
	}
	if id == "" && a.Device != "" {
		id, e = s.db.ResolveDevice(a.Device)
		if e != nil {
			fail(w, 403, "invalid device")
			return nil, ""
		}
	}
	return alas.NewPanel(a.Name, a.Device, ctx, a.Run, a.Edit, u.Role == "admin"), id
}

// panelPage issues a one-time handoff only when an isolated ALAS origin was configured.
func (s *Server) panelPage(w http.ResponseWriter, r *http.Request) {
	p, id := s.panelSelection(w, r, true, false)
	if p == nil {
		return
	}
	u := current(r)
	u.action = "alas_embed_open"
	source := "/alas/embed/proxy/?" + p.Query().Encode()
	if s.gateway.origin != "" {
		ticket := s.gateway.exchange(handoff{hash: u.Hash, user: u.Name, role: u.Role, device: id, name: p.Name}, true)
		if ticket == "" {
			fail(w, 503, "gateway busy")
			return
		}
		source = s.gateway.origin + "/alas/gateway?ticket=" + ticket
	}
	lang := r.Header.Get("Accept-Language")
	if c, e := r.Cookie("scrcpygate_locale"); e == nil {
		lang = c.Value
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Referrer-Policy", "no-referrer")
	io.WriteString(w, p.Shell(source, lang))
}

// nativePath accepts the native GUI, its WebSocket and passive resources only.
func nativePath(name string, socket bool) (bool, bool) {
	if strings.ContainsAny(name, "\\%?#:\x00") || path.Clean("/"+name) != "/"+name {
		return false, false
	}
	switch name {
	case "", "pywebio", "index.html":
		return true, false
	case "ws", "websocket", "pywebio/ws":
		return socket, false
	case "favicon.ico":
		return !socket, true
	}
	if socket {
		return false, false
	}
	root, rest, ok := strings.Cut(name, "/")
	if !ok || rest == "" {
		return false, false
	}
	switch root {
	case "static", "assets", "pywebio_static", "js", "css", "image", "codemirror", "fonts", "icons":
		switch strings.ToLower(path.Ext(rest)) {
		case ".js", ".mjs", ".css", ".svg", ".png", ".gif", ".ico", ".jpg", ".jpeg", ".webp", ".woff", ".woff2", ".ttf", ".eot", ".otf", ".wasm":
			return true, true
		}
	}
	return false, false
}

// panelProxy constructs a new request to a pinned destination, without forwarding credentials or redirects.
func (s *Server) panelProxy(w http.ResponseWriter, r *http.Request) {
	socket := strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
	name := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/alas/embed/proxy"), "/")
	allowed, static := nativePath(name, socket)
	if !allowed || socket && (r.Header.Get("Origin") == "" || r.Method != "GET") {
		fail(w, 403, "panel route denied")
		return
	}
	p, id := s.panelSelection(w, r, false, static)
	if p == nil {
		return
	}
	u := current(r)
	v, e := s.runtimeSettings()
	if e != nil || !v.enabled || v.keyFailed {
		fail(w, 503, "ALAS not configured")
		return
	}
	transport, e := v.client.Transport(r.Context())
	if e != nil {
		fail(w, 502, "ALAS unreachable")
		return
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	params := url.Values{"config": {p.Name}}
	q := r.URL.Query()
	for _, k := range []string{"v", "version", "lang", "theme", "app", "session"} {
		if val := q.Get(k); val != "" {
			if len(val) > 128 || k == "app" && val != "index" && val != "main" || k == "session" && val != "NEW" {
				fail(w, 403, "invalid panel parameter")
				return
			}
			params.Set(k, val)
		}
	}
	endpoint := v.client.Base + (&url.URL{Path: "/" + name, RawQuery: params.Encode()}).String()
	valid := func() bool {
		if !s.sessionValid(u) || u.panel != nil && time.Now().After(u.panel.expires) {
			return false
		}
		a, ok := s.panelAccess(u, id, p.Name)
		if !ok || a.Name != p.Name || a.Device != p.Device || a.Run != p.Run || a.Edit != p.Edit {
			return false
		}
		return s.db.Setting("alas_base_url", alas.DefaultURL) == v.base && s.db.Setting("alas_enabled", "false") == "true"
	}
	if socket {
		s.panelSocket(w, r, p, id, client, endpoint, v, valid)
		return
	}
	client.Timeout = 12 * time.Second
	request, e := http.NewRequestWithContext(r.Context(), r.Method, endpoint, nil)
	if e != nil {
		fail(w, 400, "invalid upstream request")
		return
	}
	response, e := client.Do(request)
	if e != nil {
		fail(w, 502, "ALAS unreachable")
		return
	}
	defer response.Body.Close()
	if response.StatusCode != 200 || response.Header.Get("Content-Encoding") != "" {
		fail(w, 502, "ALAS response rejected")
		return
	}
	maxBytes := int64(min(64<<20, max(65536, s.cfg.Int("ALAS_UPSTREAM_RESPONSE_MAX_BYTES", 16<<20))))
	body, e := io.ReadAll(io.LimitReader(response.Body, maxBytes+1))
	if e != nil || int64(len(body)) > maxBytes || v.token != "" && bytes.Contains(body, []byte(v.token)) {
		fail(w, 502, "invalid ALAS response")
		return
	}
	if !valid() {
		fail(w, 403, "panel access revoked")
		return
	}
	typ, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if !static {
		if typ != "text/html" && typ != "application/xhtml+xml" {
			fail(w, 502, "invalid ALAS document")
			return
		}
		if r.Method != "HEAD" {
			body, e = p.HTML(body)
			if e != nil {
				fail(w, 502, "invalid ALAS document")
				return
			}
		}
		typ = "text/html; charset=utf-8"
		w.Header().Set("Content-Security-Policy", "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'")
	} else {
		if typ == "text/html" || typ == "application/xhtml+xml" {
			fail(w, 502, "invalid ALAS resource")
			return
		}
		w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	}
	w.Header().Set("Content-Type", typ)
	w.Header().Set("Referrer-Policy", "no-referrer")
	if r.Method != "HEAD" {
		w.Write(body)
	}
}

// panelSocket processes both directions on one event loop so callback registration precedes invocation.
func (s *Server) panelSocket(w http.ResponseWriter, r *http.Request, p *alas.Panel, id string, client *http.Client, endpoint string, runtime runtimeSettings, valid func() bool) {
	u := current(r)
	reg := &page{ip: u.ip, panel: true, user: u.Name, hash: u.Hash, device: id, revoked: make(chan struct{})}
	if id == "" {
		reg.device = "@panel"
	}
	if !s.live.register(reg) {
		return
	}
	defer s.live.unregister(reg)
	dial, cancelDial := context.WithTimeout(r.Context(), 8*time.Second)
	remote, _, e := websocket.Dial(dial, "ws"+strings.TrimPrefix(endpoint, "http"), &websocket.DialOptions{HTTPClient: client, HTTPHeader: http.Header{"Origin": {runtime.client.Base}}})
	cancelDial()
	if e != nil {
		fail(w, 502, "ALAS unreachable")
		return
	}
	defer remote.CloseNow()
	if !valid() {
		fail(w, 403, "access revoked")
		return
	}
	browser, e := acceptSocket(w, r)
	if e != nil {
		return
	}
	defer browser.CloseNow()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	browser.SetReadLimit(1 << 20)
	remote.SetReadLimit(1 << 20)
	upstream, downstream := make(chan incoming, 2), make(chan incoming, 2)
	go readMedia(ctx, browser, upstream)
	go readMedia(ctx, remote, downstream)
	write := func(c *websocket.Conn, data []byte) error {
		ctx, done := context.WithTimeout(ctx, 3*time.Second)
		defer done()
		return c.Write(ctx, websocket.MessageText, data)
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-reg.revoked:
			browser.Close(4403, "permission revoked")
			return
		case <-ctx.Done():
			return
		case <-tick.C:
			if !valid() {
				browser.Close(4403, "permission revoked")
				return
			}
		case in, ok := <-upstream:
			if !ok {
				return
			}
			if in.kind != websocket.MessageText || !p.Upstream(in.body) || !valid() {
				browser.Close(4403, "event denied")
				return
			}
			if write(remote, in.body) != nil {
				return
			}
		case in, ok := <-downstream:
			if !ok || in.kind != websocket.MessageText {
				return
			}
			data, allowed := p.Downstream(in.body)
			if !allowed || runtime.token != "" && bytes.Contains(data, []byte(runtime.token)) || write(browser, data) != nil {
				return
			}
		}
	}
}
