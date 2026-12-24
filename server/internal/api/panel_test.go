package api

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/coder/websocket"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"
)

// nativeFixture serves a real HTML page and PyWebIO-style socket without accepting ScrcpyGate credentials.
func nativeFixture(t *testing.T) (*Server, string, string) {
	t.Helper()
	s, db := fixture(t)
	sid, _ := addViewer(t, s)
	native := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("config") != "Demo" || r.URL.Query().Has("device_id") || r.URL.Query().Has("sg_ctx") {
			t.Error("wrong context", r.URL)
		}
		for _, h := range []string{"Cookie", "Authorization", "X-Alas-Gyre-Token", "X-CSRF-Token"} {
			if r.Header.Get(h) != "" {
				t.Error("credential forwarded", h)
			}
		}
		if r.Method == "OPTIONS" {
			w.WriteHeader(204)
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" {
			var data map[string]string
			if json.NewDecoder(r.Body).Decode(&data) != nil || data["config"] != "Demo" {
				t.Error("missing confirmed selection")
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"ok":true,"config":"Demo"}`)
			return
		}
		if r.URL.Path == "/ws" {
			c, e := websocket.Accept(w, r, nil)
			if e != nil {
				t.Error(e)
				return
			}
			defer c.CloseNow()
			ctx := r.Context()
			c.Write(ctx, websocket.MessageText, []byte(`[{"command":"output","spec":{"callback_id":"next","label":"Overview"}}]`))
			_, msg, e := c.Read(ctx)
			if e != nil {
				return
			}
			if !strings.Contains(string(msg), `"task_id":"next"`) {
				t.Error("unregistered event")
			}
			c.Write(ctx, websocket.MessageText, []byte("pong"))
			c.Read(ctx)
			return
		}
		if r.URL.Path != "/" {
			t.Error("unexpected request", r.URL.Path)
		}
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Set-Cookie", "foreign=value")
		fmt.Fprint(w, `<html><head><script src="/js/main.js"></script></head><body>10.1.2.3:5555</body></html>`)
	}))
	t.Cleanup(native.Close)
	if e := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": native.URL}); e != nil {
		t.Fatal(e)
	}
	if _, e := db.Exec("INSERT INTO devices(id,name,address,created_at) VALUES ('tablet','test','emulator-5554','today')"); e != nil {
		t.Fatal(e)
	}
	id := "tablet"
	if status, detail := s.saveGrant(grant{User: "viewer", Name: "Demo", Device: &id, View: true}); status != 200 {
		t.Fatal(status, detail)
	}
	return s, sid, db.PublicID(id)
}

// TestNativeMethods permits only authorized GUI selection, with no general API tunnel.
func TestNativeMethods(t *testing.T) {
	s, sid, pub := nativeFixture(t)
	user, _ := s.guard.Session(sid)
	admin, key := adminSession(t, s)
	for _, path := range []string{"/alas/embed/proxy", "/alas/embed/proxy/"} {
		target := path + "?device_id=" + pub + "&config=Demo"
		if w := call(s, "OPTIONS", target, "", sid, ""); w.Code != 204 {
			t.Fatal("options", w.Code)
		}
		for _, method := range []string{"PUT", "PATCH", "POST", "DELETE"} {
			if w := call(s, method, target, "{}", sid, user.CSRF); w.Code != 403 {
				t.Fatal("view only", method, w.Code)
			}
			if w := call(s, method, target, "{}", admin, ""); w.Code != 400 {
				t.Fatal("csrf", method, w.Code)
			}
			for _, invalid := range []string{`{"config":"Other"}`, `{"action":"manage"}`, `{"task_id":"no"}`} {
				if w := call(s, method, target, invalid, admin, key); w.Code != 403 {
					t.Fatal(invalid, w.Code)
				}
			}
			if w := call(s, method, target, `{"config":"Demo","theme":"dark"}`, admin, key); w.Code != 200 || !strings.Contains(w.Body.String(), `"ok":true`) {
				t.Fatal(method, w.Code, w.Body)
			}
		}
	}
}

// TestNativeProxy confirms HTTP containment and duplex WS forwarding with live permission checks.
func TestNativeProxy(t *testing.T) {
	s, sid, pub := nativeFixture(t)
	q := "?device_id=" + pub + "&config=Demo"
	const proxy = "/alas/embed/proxy/"
	for _, path := range []string{"/alas/embed/" + q, proxy + q} {
		w := call(s, "GET", path, "", sid, "")
		if w.Code != 200 || !strings.Contains(w.Body.String(), proxy) || w.Header().Get("Set-Cookie") != "" || strings.Contains(w.Body.String(), "5555") {
			t.Fatal(path, w.Code, w.Header())
		}
	}
	for _, path := range []string{proxy + "api/gyre/config" + q, proxy + "%2e%2e/api/" + q, proxy + q + "&name=Other", proxy + "?config=Demo", proxy + q + "&config=Other"} {
		if w := call(s, "GET", path, "", sid, ""); w.Code != 403 && w.Code != 400 {
			t.Fatal("allowed", path, w.Code)
		}
	}
	admin, key := adminSession(t, s)
	for _, suffix := range []string{"features", "visibility"} {
		route := "/api/admin/alas/" + suffix
		if w := call(s, "GET", route, "", admin, ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"hardcoded":true`) {
			t.Fatal(route, w.Code)
		}
		if w := call(s, "PUT", route, "{}", admin, key); w.Code != 409 {
			t.Fatal(route, w.Code)
		}
	}
	server := httptest.NewServer(s)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	c, _, e := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+proxy+"ws"+q, &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {"wsid=" + sid}, "Origin": {server.URL}}})
	if e != nil {
		t.Fatal(e)
	}
	defer c.CloseNow()
	if _, b, e := c.Read(ctx); e != nil || !strings.Contains(string(b), "next") {
		t.Fatal(e, string(b))
	}
	c.Write(ctx, websocket.MessageText, []byte(`{"event":"callback","task_id":"next","data":1}`))
	if _, b, e := c.Read(ctx); e != nil || string(b) != "pong" {
		t.Fatal(e, string(b))
	}
	off := false
	if status, detail := s.saveGrant(grant{User: "viewer", Name: "Demo", Enabled: &off}); status != 200 {
		t.Fatal(status, detail)
	}
	if _, _, e := c.Read(ctx); websocket.CloseStatus(e) != 4403 {
		t.Fatal("not revoked", e)
	}
}

// TestNativeGateway verifies the single-use exchange, per-tab cookie and source-login revocation.
func TestNativeGateway(t *testing.T) {
	const origin = "https://panel.example"
	t.Setenv("ALAS_EMBED_ORIGIN", origin)
	s, sid, pub := nativeFixture(t)
	path := "/alas/embed/?config=Demo&device_id=" + pub
	w := call(s, "GET", path, "", sid, "")
	ticket := regexp.MustCompile(`https://panel.example/alas/gateway/?\?ticket=[A-Za-z0-9_-]+`).FindString(w.Body.String())
	if w.Code != 200 || ticket == "" {
		t.Fatal(w.Code, "missing handoff")
	}
	get := func(url string, cookie *http.Cookie) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", url, nil)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		out := httptest.NewRecorder()
		s.ServeHTTP(out, r)
		return out
	}
	w = get(ticket, nil)
	if w.Code != 303 || len(w.Result().Cookies()) != 1 {
		t.Fatal(w.Code, w.Body)
	}
	dest := origin + w.Header().Get("Location")
	cookie := w.Result().Cookies()[0]
	if !cookie.HttpOnly || !cookie.Secure || get(ticket, nil).Code != 401 || get(dest, nil).Code != 401 || get(dest, cookie).Code != 200 {
		t.Fatal("isolation or replay failed")
	}
	write := func(from string) int {
		req := httptest.NewRequest("POST", dest, strings.NewReader("{}"))
		req.Header.Set("Origin", from)
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(cookie)
		out := httptest.NewRecorder()
		s.ServeHTTP(out, req)
		return out.Code
	}
	if write("") != 403 || write("https://localhost") != 403 || write(origin) != 403 {
		t.Fatal("write permission or origin")
	}
	id := "tablet"
	if status, detail := s.saveGrant(grant{User: "viewer", Name: "Demo", Device: &id, View: true, Edit: true}); status != 200 {
		t.Fatal(status, detail)
	}
	if code := write(origin); code != 401 {
		t.Fatal("stale permission", code)
	}
	w = call(s, "GET", path, "", sid, "")
	ticket = regexp.MustCompile(`https://panel.example/alas/gateway/?\?ticket=[A-Za-z0-9_-]+`).FindString(w.Body.String())
	w = get(ticket, nil)
	if w.Code != 303 {
		t.Fatal("new ticket", w.Code)
	}
	dest, cookie = origin+w.Header().Get("Location"), w.Result().Cookies()[0]
	if write(origin) != 200 || write("") != 403 {
		t.Fatal("authorized panel form")
	}
	if get("https://panel.example:443/api/me", &http.Cookie{Name: "wsid", Value: sid}).Code != 404 {
		t.Fatal("gateway default port changed scope")
	}
	if get(origin+"/api/me", &http.Cookie{Name: "wsid", Value: sid}).Code != 404 || call(s, "GET", "/alas/embed/proxy/?config=Demo&device_id="+pub, "", sid, "").Code != 404 {
		t.Fatal("origin crossover")
	}
	if _, e := s.db.Exec("DELETE FROM sessions WHERE username='viewer'"); e != nil {
		t.Fatal(e)
	}
	if get(dest, cookie).Code != 401 {
		t.Fatal("orphan panel")
	}
}
