package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// addViewer creates a logged-in, ordinary account with no device grants.
func addViewer(t *testing.T, s *Server) (string, string) {
	t.Helper()
	if _, e := s.db.Exec(`INSERT INTO users(username,password_hash,role,created_at) SELECT 'viewer',password_hash,'user',created_at FROM users WHERE username='admin'`); e != nil {
		t.Fatal(e)
	}
	sid, _, e := s.guard.Login(s.cfg, "viewer", "demo-login-password", "ip", "", "", "", false)
	if e != nil {
		t.Fatal(e)
	}
	u, e := s.guard.Session(sid)
	if e != nil {
		t.Fatal(e)
	}
	return sid, u.CSRF
}

// TestAlasBindings runs the administrator and viewer paths against one simulated legacy Runtime.
func TestAlasBindings(t *testing.T) {
	s, db := fixture(t)
	if e := db.Provision(); e != nil {
		t.Fatal(e)
	}
	admin, key := adminSession(t, s)
	user, csrf := addViewer(t, s)
	initial := call(s, "GET", "/api/admin/alas/permissions", "", admin, key)
	var initialPage M
	if initial.Code != 200 || json.Unmarshal(initial.Body.Bytes(), &initialPage) != nil || len(initialPage["bindings"].([]any)) != 2 {
		t.Fatal("missing accounts")
	}
	for _, raw := range initialPage["bindings"].([]any) {
		a := raw.(M)
		if a["effective"] != false || a["user_active"] != true {
			t.Fatal("unbound account state", a)
		}
	}
	var actions atomic.Int32
	var stopFails atomic.Bool
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Alas-Gyre-Token") != "demo-value" {
			w.WriteHeader(403)
			return
		}
		if r.URL.Query().Get("config") != "Demo" {
			t.Error("unbound configuration", r.URL)
			w.WriteHeader(404)
			return
		}
		if r.Method == "POST" {
			actions.Add(1)
			if stopFails.Load() && strings.HasSuffix(r.URL.Path, "stop") {
				w.WriteHeader(409)
				return
			}
			if strings.HasSuffix(r.URL.Path, "restart") {
				w.WriteHeader(404)
				return
			}
		}
		fmt.Fprint(w, `{"ok":true,"config":"Demo","status":"idle","task":"sample","info":"private-field"}`)
	}))
	defer up.Close()
	token, e := db.Seal("v1:", "demo-value")
	if e != nil {
		t.Fatal(e)
	}
	if e = db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL, "alas_token": token}); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec(`INSERT INTO devices(id,name,address,created_at) VALUES ('internal','demo','10.0.0.7:5555','today'),('other','second','10.0.0.8:5555','today')`); e != nil {
		t.Fatal(e)
	}
	const permissions = "/api/admin/alas/permissions"
	const run = "/api/alas/toggle"
	const selectConfig = `{"config_name":"Demo","action":"toggle"}`
	const binding = `{"config_name":"Demo","device_id":"internal","username":"viewer"`
	check := func(method, path, payload, sid, secret string, code int, expected string) string {
		t.Helper()
		w := call(s, method, path, payload, sid, secret)
		data := w.Body.String()
		if w.Code != code || !strings.Contains(data, expected) || strings.Contains(data, "private-field") || strings.Contains(data, "demo-value") || strings.Contains(data, "5555") || strings.Contains(data, "internal") {
			t.Fatalf("%s %s %d %s", method, path, w.Code, data)
		}
		return data
	}
	check("PUT", permissions, binding+"}", admin, key, 409, "")
	check("POST", run, selectConfig, user, csrf, 403, "")
	check("PUT", permissions, binding+`,"grant_view":true}`, admin, key, 200, `"can_run":false`)
	data := check("GET", "/api/alas/configs", "", user, csrf, 200, `"default_config":"Demo"`)
	var catalog struct {
		Configs []struct {
			ID string `json:"device_id"`
		}
	}
	if json.Unmarshal([]byte(data), &catalog) != nil || len(catalog.Configs) != 1 || !strings.HasPrefix(catalog.Configs[0].ID, "dev_") {
		t.Fatal(data)
	}
	check("GET", "/api/alas/status?config=Demo&device_id="+catalog.Configs[0].ID, "", user, csrf, 200, `"task":"sample"`)
	check("GET", "/api/alas/status?config=Unbound", "", user, csrf, 403, "")
	check("POST", run, selectConfig, user, csrf, 403, "")
	check("PUT", permissions, binding+`,"can_run":true}`, admin, key, 200, `"can_run":true`)
	check("PUT", permissions, strings.Replace(binding, "internal", "other", 1)+"}", admin, key, 409, "alas_binding_move_confirm")
	check("POST", run, selectConfig, user, csrf, 200, `"action":"restart"`)
	if actions.Load() != 3 {
		t.Fatal(actions.Load())
	}
	stopFails.Store(true)
	check("POST", run, selectConfig, user, csrf, 200, `"status_code":409`)
	if actions.Load() != 5 {
		t.Fatal("started after stop failure")
	}
	if _, e = db.Exec("UPDATE users SET expires_at=1 WHERE username='viewer'"); e != nil {
		t.Fatal(e)
	}
	check("POST", run, selectConfig, user, csrf, 403, "")
	if _, e = db.Exec("UPDATE users SET expires_at=NULL WHERE username='viewer'"); e != nil {
		t.Fatal(e)
	}
	check("PUT", permissions, binding+`,"enabled":false}`, admin, key, 200, `"assignments":[]`)
	var n int
	if e = db.QueryRow("SELECT count(*) FROM user_devices").Scan(&n); e != nil || n != 0 {
		t.Fatal("permission leak", n, e)
	}
	check("POST", run, selectConfig, user, csrf, 403, "")
	if actions.Load() != 5 {
		t.Fatal("unexpected task control")
	}
}
