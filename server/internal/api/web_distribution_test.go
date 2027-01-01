package api

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/web"
)

const webSettingPath = "/api/admin/settings/web"

func TestWebDistributionAccess(t *testing.T) {
	s, _ := fixture(t)
	admin, csrf := adminSession(t, s)
	viewer, vcsrf := addViewer(t, s)
	check := func(enabled bool) {
		t.Helper()
		w := call(s, "GET", "/api/admin/settings", "", admin, "")
		var m M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil || m["webEnabled"] != enabled {
			t.Fatalf("settings status %d webEnabled=%v, want %v", w.Code, m["webEnabled"], enabled)
		}
	}
	check(true)
	const off = `{"enabled":false}`
	for _, tc := range []struct {
		sid, key, body string
		want           int
	}{
		{"", "", "{}", 401}, {viewer, vcsrf, off, 403}, {admin, "", off, 400},
		{admin, csrf, "{}", 400}, {admin, csrf, `{"enabled":null}`, 400},
		{admin, csrf, `{"enabled":"false"}`, 400}, {admin, csrf, `{"enabled":false,"extra":1}`, 400},
	} {
		if w := call(s, "PUT", webSettingPath, tc.body, tc.sid, tc.key); w.Code != tc.want {
			t.Fatalf("invalid update: got %d want %d", w.Code, tc.want)
		}
		check(true)
	}
	if w := call(s, "PUT", webSettingPath, off, admin, csrf); w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":false`) {
		t.Fatal(w.Code, w.Body)
	}
	check(false)
	if w := call(s, "PUT", webSettingPath, `{"enabled":true}`, viewer, vcsrf); w.Code != 403 {
		t.Fatal(w.Code)
	}
	for _, op := range []struct{ method, path, body string }{
		{"PUT", "", "{\"accessLogEnabled\":true,\"webEnabled\":true}"},
		{"POST", "/import", `{"settings":{"webEnabled":true}}`},
		{"POST", "/reset", "{}"},
	} {
		if w := call(s, op.method, "/api/admin/settings"+op.path, op.body, admin, csrf); w.Code != 200 {
			t.Fatal(w.Code, w.Body)
		}
		check(false)
	}
	// A fresh server connected to the same database has no process-local defaults to rely on.
	again, e := New(s.db, s.cfg, s.events, s.root)
	if e != nil {
		t.Fatal(e)
	}
	defer again.Close()
	if w := call(again, "GET", "/login", "", "", ""); w.Code != 404 {
		t.Fatal("disabled state lost on restart", w.Code)
	}
	if w := call(again, "PUT", webSettingPath, `{"enabled":true}`, admin, csrf); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call(again, "GET", "/login", "", "", ""); w.Code != 200 || !strings.Contains(w.Body.String(), "ScrcpyGateConfig") {
		t.Fatal("login did not return", w.Code)
	}
}

func TestClientCapabilitiesAndWebOff(t *testing.T) {
	t.Setenv("SG_RTC_LAN_IP", "192.168.1.123")
	t.Setenv("ALLOWED_HOSTS", "192.168.1.123")
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	viewer, csrf := addViewer(t, s)
	const access = "/api/access-status"
	if w := call(s, "GET", access, "", "", ""); strings.TrimSpace(w.Body.String()) != `{"ok":true}` {
		t.Fatal("legacy access-status changed")
	}
	if w := call(s, "PUT", webSettingPath, `{"enabled":false}`, admin, key); w.Code != 200 {
		t.Fatal(w.Code)
	}
	for _, path := range append([]string{"/favicon.ico", "/static/assets/index.js", "/auth/oidc/callback", webUIPath, webUIPath + "socket"}, web.Routes...) {
		if w := call(s, "GET", path, "", admin, ""); w.Code != 404 || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Header().Get("Content-Type"), "html") {
			t.Fatal(path, w.Code)
		}
	}
	for _, mode := range []string{"probe", "1", "route"} {
		for _, sid := range []string{"", viewer, admin} {
			w := call(s, "GET", access+"?client="+mode, "", sid, "")
			var data M
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &data) != nil || data["ok"] != true || data["gate"] != float64(1) {
				t.Fatal(mode, w.Code, w.Body)
			}
			if mode == "1" {
				site, ok := data["site"].(M)
				if !ok || site["title"] == nil || data["panel"] != false || data["alas_native"] != true || data["rtc"] != true {
					t.Fatal(data)
				}
			} else if data["site"] != nil || data["panel"] != nil {
				t.Fatal("unexpected site data", mode)
			}
			if (data["lan_ip"] == "192.168.1.123") != (mode != "probe" && sid == admin) {
				t.Fatal("LAN hint visibility", mode)
			}
		}
	}
	for path, want := range map[string]int{"/healthz": 200, "/api/auth/challenge?status=1": 200, "/api/me": 401, "/ws/events": 401, "/ws/devices/any/video": 401, "/ws/devices/any/control": 401} {
		if w := call(s, "GET", path, "", "", ""); w.Code != want {
			t.Fatal(path, w.Code)
		}
	}
	up := serveALAS(t, testALAS{names: []string{"Demo"}})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO devices(id,name,address,created_at) VALUES('test','demo','10.0.0.7:5555','today')"); err != nil {
		t.Fatal(err)
	}
	id := db.PublicID("test")
	if code, err := s.saveGrant(grant{User: "viewer", Name: "Demo", Device: &id, View: true}); code != 200 {
		t.Fatal(code, err)
	}
	for _, path := range []string{"configs", "status?config=Demo&device_id=" + id, "config-fields?config=Demo&device_id=" + id} {
		if w := call(s, "GET", "/api/alas/"+path, "", viewer, ""); w.Code != 200 || !json.Valid(w.Body.Bytes()) {
			t.Fatal(path, w.Code)
		}
	}
	if w := call(s, "POST", "/api/alas/toggle", `{"config_name":"Demo","action":"toggle"}`, viewer, csrf); w.Code != 403 {
		t.Fatal("viewer may control ALAS", w.Code)
	}
}
