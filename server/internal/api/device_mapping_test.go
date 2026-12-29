package api

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestDeviceOnlyMapping(t *testing.T) {
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	viewer, csrf := addViewer(t, s)
	if _, err := db.Exec(`INSERT INTO devices(id,name,address,created_at) VALUES
 ('raw-a','Desk','a.test:5555',''),('raw-b','Tablet','b.test:5555','')`); err != nil {
		t.Fatal(err)
	}
	const path = "/api/admin/alas/permissions"
	id := db.PublicID("raw-a")
	mapping := `{"device_only":true,"config_name":"Demo.json","device_id":"` + id + `"`
	const other = `{"device_only":true,"config_name":"Demo","device_id":"raw-b"`
	const grantViewer = `{"username":"viewer","config_name":"Demo","device_id":"raw-a"`
	put := func(payload string, code int) string {
		t.Helper()
		w := call(s, "PUT", path, payload, admin, key)
		data := w.Body.String()
		if w.Code != code || strings.Contains(data, "raw-") || strings.Contains(data, ":5555") || strings.Contains(payload, `"device_only":true`) && strings.Contains(data, `"push_`) {
			t.Fatal(payload, w.Code, data)
		}
		return data
	}
	if w := call(s, "PUT", path, mapping+"}", viewer, csrf); w.Code != 403 {
		t.Fatal("viewer changed a mapping", w.Code)
	}
	put(mapping+`,"username":"viewer"}`, 400)
	put(mapping+`,"grant_view":true}`, 400)
	put(`{"device_only":true,"config_name":"Demo"}`, 400)
	put(`{"config_name":"Demo","device_id":"raw-a"}`, 400)
	put(mapping+"}", 200)
	var result struct{ Assignments []M }
	if err := json.Unmarshal([]byte(put(mapping+"}", 200)), &result); err != nil || len(result.Assignments) != 1 {
		t.Fatal(result, err)
	}
	a := result.Assignments[0]
	if a["device_only"] != true || a["username"] != "" || a["config_name"] != "Demo" || a["device_id"] != id || a["can_run"] != false || a["can_edit"] != false {
		t.Fatal(a)
	}
	var count int
	if err := db.QueryRow("SELECT (SELECT count(*) FROM user_alas_configs)+(SELECT count(*) FROM user_devices)").Scan(&count); err != nil || count != 0 {
		t.Fatal("mapping granted account permissions", count, err)
	}
	if code, detail := s.saveGrant(grant{User: "admin", Name: "Demo", Device: &id, automatic: "a.test:5555"}); code != 409 || detail != "already_bound" {
		t.Fatal("auto-bind replaced a manual mapping", code, detail)
	}
	v, err := s.alasSettingsSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	s.armRunningALASGuard(v, "Demo")
	if s.alasGuardEnabled(v, "Demo") {
		t.Fatal("mapping alone armed a guard")
	}
	if err := s.setALASGuard(v, "Demo", "admin", true); err != nil || !s.alasGuardEnabled(v, "Demo") {
		t.Fatal("explicit admin preference rejected", err)
	}
	s.clearALASGuard(v, "Demo")
	for _, url := range []string{"/api/admin/overview/alas", "/api/admin/alas?overview=1"} {
		w := call(s, "GET", url, "", admin, key)
		var payload M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &payload) != nil {
			t.Fatal(url, w.Code, w.Body)
		}
		if nested, ok := payload["status"].(M); ok {
			payload = nested
		}
		statuses := payload["config_statuses"].([]any)
		if len(statuses) != 1 || statuses[0].(M)["device_id"] != id || statuses[0].(M)["username"] != "" || statuses[0].(M)["device_only"] != true {
			t.Fatal(url, statuses)
		}
	}
	if _, err := db.Exec("INSERT INTO user_devices(username,device_id,can_control) VALUES('viewer','raw-a',0)"); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", "?device_id=" + id} {
		w := call(s, "GET", "/api/alas/configs"+suffix, "", viewer, csrf)
		if w.Code != 200 || strings.Contains(w.Body.String(), "Demo") {
			t.Fatal("mapping visible to viewer", w.Code, w.Body)
		}
	}
	if w := call(s, "GET", "/api/alas/configs?device_id="+id, "", admin, key); w.Code != 200 || !strings.Contains(w.Body.String(), `"config_name":"Demo"`) {
		t.Fatal(w.Code, w.Body)
	}
	if w := call(s, "POST", "/api/alas/toggle", `{"config":"Demo","device_id":"`+id+`"}`, viewer, csrf); w.Code != 403 {
		t.Fatal("mapping allowed control", w.Code)
	}
	// A stale deletion must not erase a mapping moved from another tab.
	if data := put(other+"}", 409); !strings.Contains(data, "alas_binding_move_confirm") {
		t.Fatal(data)
	}
	put(other+`,"confirm_move":true}`, 200)
	put(mapping+`,"enabled":false}`, 409)
	put(mapping+`,"confirm_move":true}`, 200)
	put(`{"username":"viewer","config_name":"demo","device_id":"raw-b","grant_view":true,"confirm_move":true}`, 409)
	if _, err := db.Exec(`INSERT INTO user_alas_configs(username,config_name,device_id,updated_at) VALUES('admin','Legacy.json','raw-b',0)`); err != nil {
		t.Fatal(err)
	}
	put(strings.Replace(mapping, "Demo.json", "legacy", 1)+"}", 409)
	put(grantViewer+"}", 200)
	s.armRunningALASGuard(v, "Demo")
	if !s.alasGuardEnabled(v, "Demo") {
		t.Fatal("ordinary guard behavior lost for assigned instance")
	}
	put(other+`,"confirm_move":true}`, 409)
	const matrix = "/api/admin/users/viewer/permissions"
	for _, row := range []string{`{"config_name":"DEMO","device_id":"raw-b","grant_view":true}`, mapping + "}"} {
		w := call(s, "PUT", matrix, `{"device_permissions":[],"alas_assignments":[`+row+`]}`, admin, key)
		if w.Code != 400 {
			t.Fatal("invalid matrix row accepted", w.Code, w.Body)
		}
	}
	if w := call(s, "GET", "/api/alas/configs?device_id="+id, "", viewer, csrf); w.Code != 200 || !strings.Contains(w.Body.String(), `"config_name":"Demo"`) {
		t.Fatal("missing grant after rollback", w.Code, w.Body)
	}
	data := put(mapping+`,"enabled":false}`, 200)
	if strings.Contains(data, `"device_only":true`) || !strings.Contains(data, `"config_name":"Demo"`) {
		t.Fatal("removing mapping changed grant", data)
	}
	put(other+"}", 409)
	put(mapping+"}", 200)
	data = put(grantViewer+`,"enabled":false}`, 200)
	if !strings.Contains(data, `"device_only":true`) {
		t.Fatal("removing grant removed mapping", data)
	}
}
