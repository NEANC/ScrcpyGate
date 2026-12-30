package api

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestAccountAdministration verifies permanent-admin protection, confirmation, revocation and the private inbox.
func TestAccountAdministration(t *testing.T) {
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	const path = "/api/admin/users"
	update := func(input string, code int) {
		t.Helper()
		w := call(s, "PUT", path, input, admin, key)
		if w.Code != code || strings.Contains(w.Body.String(), "password_hash") {
			t.Fatal(input, w.Code, w.Body)
		}
	}
	update(`{"username":"admin","enabled":false}`, 400)
	update(`{"username":"admin","expires_at":1000}`, 400)
	update(`{"username":"staff","password":"demo-login-password","enabled":"maybe"}`, 400)
	update(`{"username":"staff","password":"demo-login-password","qq":"1234567"}`, 200)
	sid, _, e := s.guard.Login(s.cfg, "staff", "demo-login-password", "ip", "", "", "", false)
	if e != nil {
		t.Fatal(e)
	}
	u, e := s.guard.Session(sid)
	if e != nil {
		t.Fatal(e)
	}
	var created string
	if e = db.QueryRow("SELECT created_at FROM users WHERE username='staff'").Scan(&created); e != nil {
		t.Fatal(e)
	}
	if me := call(s, "GET", "/api/me", "", sid, ""); !strings.Contains(me.Body.String(), `"created_at":"`+created+`"`) {
		t.Fatal("missing account creation time")
	}
	update(`{"username":"staff","password":"demo-changed-password"}`, 400)
	update(`{"username":"staff","alas_visible":false,"expires_at":123}`, 200)
	if w := call(s, "GET", "/api/me", "", sid, ""); w.Code != 401 {
		t.Fatal("expiry change kept login")
	}
	sid, _, e = s.guard.Login(s.cfg, "staff", "demo-login-password", "ip", "", "", "", false)
	if e != nil {
		t.Fatal(e)
	}
	u, e = s.guard.Session(sid)
	if e != nil {
		t.Fatal(e)
	}
	const inbox = "/api/notifications"
	for range 2 {
		w := call(s, "GET", inbox, "", sid, "")
		if w.Code != 200 || strings.Count(w.Body.String(), `"account_expired"`) != 1 || strings.Contains(w.Body.String(), "1234567") {
			t.Fatal(w.Code, w.Body)
		}
	}
	w := call(s, "POST", inbox+"/read", `{"all":true}`, sid, u.CSRF)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"unread":0`) {
		t.Fatal(w.Code, w.Body)
	}
	update(`{"username":"staff","expires_at":null,"role":"admin"}`, 200)
	if w = call(s, "GET", "/api/me", "", sid, ""); w.Code != 401 {
		t.Fatal("role change kept login")
	}
	if _, e = db.Exec("INSERT INTO devices(id,name,address,created_at) VALUES('d','device','demo','today');INSERT INTO user_devices(username,device_id) VALUES('staff','d')"); e != nil {
		t.Fatal(e)
	}
	update(`{"username":"staff","role":"user"}`, 200)
	if s.canDevice("staff", "d", false) {
		t.Fatal("admin grants survived demotion")
	}
	if _, e = db.Exec("INSERT INTO oidc_links VALUES('staff','https://id.example','viewer')"); e != nil {
		t.Fatal(e)
	}
	update(`{"username":"staff","password":"demo-changed-password","current_password":"demo-login-password"}`, 200)
	var linked bool
	if e = db.QueryRow("SELECT EXISTS(SELECT 1 FROM oidc_links WHERE username='staff')").Scan(&linked); e != nil || linked {
		t.Fatal("password reset left an external login", e)
	}
	if w = call(s, "DELETE", path+"/staff", `{"current_password":"demo-login-password"}`, admin, key); w.Code != 200 || strings.Contains(w.Body.String(), `"staff"`) {
		t.Fatal(w.Code, w.Body)
	}
	if w = call(s, "DELETE", path+"/admin", "{}", admin, key); w.Code != 403 {
		t.Fatal(w.Code)
	}
}

// TestPermissionMatrix keeps automatic viewing grants distinct from manual grants and rolls back invalid replacements.
func TestPermissionMatrix(t *testing.T) {
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	addViewer(t, s)
	if _, e := db.Exec("INSERT INTO devices(id,name,address,created_at) VALUES('d','device','demo','today'),('e','more','demo2','today')"); e != nil {
		t.Fatal(e)
	}
	put := func(payload string, code int) {
		t.Helper()
		w := call(s, "PUT", "/api/admin/users/viewer/permissions", payload, admin, key)
		var m M
		if w.Code != code || json.Unmarshal(w.Body.Bytes(), &m) != nil || code == 200 && m["alas"] == nil {
			t.Fatal(w.Code, w.Body)
		}
	}
	put(`{"device_permissions":[{"device_id":"e","can_view":true,"can_control":true}],"alas_assignments":[{"device_id":"d","config_name":"Demo","grant_view":true}]}`, 200)
	put(`{"device_permissions":[{"device_id":"missing","can_view":true}],"alas_assignments":[]}`, 400)
	put(`{"device_permissions":[],"alas_assignments":[{"device_id":"d","config_name":"Demo","grant_view":true},{"config_name":"demo"}]}`, 400)
	if !s.canDevice("viewer", "d", false) || !s.canDevice("viewer", "e", true) {
		t.Fatal("partial overwrite")
	}
	put(`{"devicePermissions":[{"deviceId":"d","canView":true}]}`, 200)
	names, _ := s.userConfigNames("viewer")
	if len(names) != 1 || s.canDevice("viewer", "e", true) {
		t.Fatal(names)
	}
	put(`{"device_permissions":[{"device_id":"d","can_view":true}],"alas_assignments":[]}`, 200)
	if s.canDevice("viewer", "d", false) {
		t.Fatal("stale ALAS view")
	}
}
