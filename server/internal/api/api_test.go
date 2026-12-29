package api

import (
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// fixture runs the actual router without external device or delivery workers.
func fixture(t *testing.T) (*Server, *storage.Store) {
	return fixtureAt(t, "")
}

// fixtureAt also supports a secure public origin for redirect-based authentication.
func fixtureAt(t *testing.T, public string) (*Server, *storage.Store) {
	t.Helper()
	db, e := storage.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })
	if _, e = db.InitAdmin("demo-login-password"); e != nil {
		t.Fatal(e)
	}
	t.Setenv("LOGIN_CAPTCHA_BITS_BASE", "8")
	t.Setenv("SESSION_COOKIE_SECURE", "false")
	t.Setenv("PUBLIC_BASE_URL", public)
	c, e := config.Load()
	if e != nil {
		t.Fatal(e)
	}
	events := audit.Start(db)
	t.Cleanup(events.Close)
	s, e := New(db, c, events, filepath.Join("..", "..", ".."))
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(s.Close)
	return s, db
}

// TestMirrorDiagnosticsAreNotPersisted keeps obsolete mirror histories out of new stores.
func TestMirrorDiagnosticsAreNotPersisted(t *testing.T) {
	_, db := fixture(t)
	if _, err := os.Stat(filepath.Join(db.Dir, "mirror-history.sqlite3")); !os.IsNotExist(err) {
		t.Fatalf("mirror history database exists or could not be checked: %v", err)
	}
	var table string
	if err := db.QueryRow("SELECT name FROM sqlite_master WHERE type='table' AND name='viewer_watch_sessions'").Scan(&table); err == nil {
		t.Fatal("viewer watch history table exists")
	}
}

// call exercises same-origin browser requests, optionally using a session.
func call(s *Server, method, path, body, sid, csrf string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://localhost"+path, strings.NewReader(body))
	r.Header.Set("Origin", "http://localhost")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-CSRF-Token", csrf)
	if sid != "" {
		r.AddCookie(&http.Cookie{Name: "wsid", Value: sid})
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

// TestAdminShell verifies the protected entry point on every administrative deep link.
func TestAdminShell(t *testing.T) {
	s, _ := fixture(t)
	sid, csrf := adminSession(t, s)
	for _, path := range []string{"/admin", "/devices", "/users", "/mirror-admin", "/alas", "/quality", "/security", "/logs", "/push", "/site", "/mirror", "/"} {
		w := call(s, "GET", path, "", sid, "")
		page := w.Body.String()
		if w.Code != 200 || strings.Count(page, csrf) != 1 || strings.Count(page, `id="app"`) != 1 || strings.Count(page, `type="module"`) != 1 || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("invalid gateway shell for %s: %d %s", path, w.Code, page)
		}
	}
	for group, dest := range map[string]string{"login": "/site#login", "sessions": "/security#sessions", "logs": "/logs#maintenance"} {
		w := call(s, "GET", "/quality?group="+group, "", sid, "")
		if w.Code != 302 || w.Header().Get("Location") != dest {
			t.Fatalf("group %s got %d %s", group, w.Code, w.Header().Get("Location"))
		}
	}
}

// TestWebLogin exercises the built entry, its assets and the real browser proof implementation.
func TestWebLogin(t *testing.T) {
	s, db := fixture(t)
	for _, path := range []string{"/", "/admin", "/users", "/alas", "/mirror", "/quality", "/security", "/devices", "/site", "/mirror-admin", "/logs", "/push"} {
		if w := call(s, "GET", path, "", "", ""); w.Code != 302 || w.Header().Get("Location") != "/login" {
			t.Fatal(path, w.Code)
		}
	}
	page := call(s, "GET", "/login", "", "", "")
	body := page.Body.String()
	if page.Code != 200 || !strings.Contains(body, "window.ScrcpyGateConfig") || strings.Index(body, "ScrcpyGateConfig") > strings.Index(body, `type="module"`) {
		t.Fatal("runtime configuration must precede the module", body)
	}
	nonce := regexp.MustCompile(`nonce="([^"]+)"`).FindStringSubmatch(body)
	if len(nonce) != 2 || !strings.Contains(page.Header().Get("Content-Security-Policy"), "'nonce-"+nonce[1]+"'") {
		t.Fatal("configuration nonce missing from CSP")
	}
	again := call(s, "GET", "/login", "", "", "")
	if strings.Contains(again.Body.String(), nonce[1]) {
		t.Fatal("reused nonce")
	}
	assets := regexp.MustCompile(`(src|href)="(/static/assets/[^"]+)"`).FindAllStringSubmatch(body, -1)
	if len(assets) < 2 {
		t.Fatal("missing entry CSS or JS", body)
	}
	for _, asset := range assets {
		for _, method := range []string{"GET", "HEAD"} {
			w := call(s, method, asset[2], "", "", "")
			if w.Code != 200 || !strings.Contains(w.Header().Get("Cache-Control"), "immutable") || (method == "GET") != (w.Body.Len() > 0) {
				t.Fatal(method, asset, w.Code)
			}
		}
	}
	for _, path := range []string{"/static/assets/", "/static/manifest.json", "/static/assets/../manifest.json", "/static/assets/unknown.js", "/static/verification.worker.ts"} {
		if w := call(s, "GET", path, "", "", ""); w.Code != 404 {
			t.Fatal(path, w.Code)
		}
	}
	post := func(body string) *httptest.ResponseRecorder { return call(s, "POST", "/api/auth/login", body, "", "") }
	if w := post(`{"username":"admin","password":"invalid"}`); w.Code != 401 || !strings.Contains(w.Body.String(), `"captcha_required":true`) {
		t.Fatal(w.Body)
	}
	good := `{"username":"admin","password":"demo-login-password"}`
	if w := post(good); w.Code != 400 || !strings.Contains(w.Body.String(), "CAPTCHA_REQUIRED") {
		t.Fatal(w.Code, w.Body)
	}
	challenge := call(s, "GET", "/api/auth/challenge?user=admin", "", "", "")
	if w := call(s, "GET", "/api/auth/challenge?user=admin", "", "", ""); w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatal("missing cooldown")
	}
	cmd := exec.Command("node", "--no-warnings", "frontend/tests/proof.ts")
	cmd.Dir = filepath.Join("..", "..", "..")
	cmd.Stdin = challenge.Body
	proof, e := cmd.CombinedOutput()
	if e != nil {
		t.Fatal(string(proof), e)
	}
	login := post(good[:len(good)-1] + `,"proof":"` + string(proof) + `"}`)
	if login.Code != 200 {
		t.Fatal(login.Code, login.Body)
	}
	var me map[string]any
	if e = json.Unmarshal(login.Body.Bytes(), &me); e != nil {
		t.Fatal(e)
	}
	sid, csrf := login.Result().Cookies()[0].Value, me["csrf_token"].(string)
	if w := call(s, "GET", "/admin", "", sid, ""); w.Code != 200 || !strings.Contains(w.Body.String(), csrf) {
		t.Fatal("admin CSRF", w.Code)
	}
	if w := call(s, "GET", "/api/me", "", sid, ""); w.Code != 200 || strings.Contains(w.Body.String(), "password_hash") {
		t.Fatal("leaked credentials")
	}
	if w := call(s, "POST", "/api/auth/logout", "{}", sid, ""); w.Code != 400 {
		t.Fatal("missing CSRF protection")
	}
	if w := call(s, "PUT", "/api/admin/login-guard", `{"captcha_enabled":false}`, sid, csrf); w.Code != 200 || !strings.Contains(w.Body.String(), `"pow_provider":"builtin"`) {
		t.Fatal(w.Code, w.Body)
	}
	if w := call(s, "GET", "/api/auth/challenge", "", "", ""); !strings.Contains(w.Body.String(), `"captcha_enabled":false`) {
		t.Fatal(w.Body)
	}
	if w := call(s, "POST", "/api/auth/logout", "{}", sid, csrf); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if w := call(s, "GET", "/api/me", "", sid, ""); w.Code != 401 {
		t.Fatal("session still active")
	}
	if _, e = db.Exec("UPDATE users SET enabled=0"); e != nil {
		t.Fatal(e)
	}
	if w := post(good); w.Code != 401 {
		t.Fatal("disabled user", w.Code)
	}
}

// TestGate checks host, origin, proxy and ban boundaries before handlers run.
func TestGate(t *testing.T) {
	s, db := fixture(t)
	for h, v := range map[string]string{"Origin": "https://elsewhere.test", "X-Forwarded-For": "127.0.0.1"} {
		r := httptest.NewRequest("GET", "http://localhost/login", nil)
		r.Header.Set(h, v)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatal(h, w.Code)
		}
	}
	if e := db.Save(map[string]string{"geo_mode": "enforce"}); e != nil {
		t.Fatal(e)
	}
	if w := call(s, "GET", "/login", "", "", ""); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if w := call(s, "GET", "/healthz", "", "", ""); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if w := call(s, "GET", "/api/admin/geo/status", "", "", ""); w.Code != 404 {
		t.Fatal("removed GeoIP route", w.Code)
	}
}
