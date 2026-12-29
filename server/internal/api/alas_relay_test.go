package api

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/notification"
	"go.yaml.in/yaml/v3"
)

// TestALASRelay exercises the real router and the native PyWebIO field callbacks.
func TestALASRelay(t *testing.T) {
	s, db := fixture(t)
	if err := db.Provision(); err != nil {
		t.Fatal(err)
	}
	admin, csrf := adminSession(t, s)
	viewer, viewerCSRF := addViewer(t, s)
	var mu sync.Mutex
	running := true
	const original = "provider: custom\nurl: https://example.org/private"
	fields := map[string]string{"Demo": "provider: null", "Shared": original}
	up := serveALAS(t, testALAS{names: []string{"Demo", "Shared"},
		state: func(name string) bool { mu.Lock(); defer mu.Unlock(); return name == "Demo" && running },
		read:  func(name string) string { mu.Lock(); defer mu.Unlock(); return fields[name] },
		write: func(name, value string) { mu.Lock(); defer mu.Unlock(); fields[name] = value },
	})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO devices(id,name,address,created_at) VALUES('id','Phone','10.0.0.1:5555','today');
	INSERT INTO user_devices(username,device_id,can_view) VALUES('viewer','id',1);
	INSERT INTO user_alas_configs(username,config_name,config_key,device_id,updated_at) VALUES
	('viewer','Demo','demo','id',1),('viewer','Shared','shared','id',1),('admin','Shared','shared','id',1)`); err != nil {
		t.Fatal(err)
	}
	q := notification.Queue{DB: db, Root: s.root}
	if err := q.Save(notification.Config{Provider: "custom", URL: "https://example.org/hook", Enabled: true, Events: []string{"alas_error"}}); err != nil {
		t.Fatal(err)
	}
	const path = "/api/admin/alas/relay"
	const enable = `{"enabled":true,"origin":"http://scrcpygate:5000"}`
	if w := call(s, "PUT", path, enable, viewer, viewerCSRF); w.Code != 403 {
		t.Fatal(w.Code)
	}
	request := func(body string) string {
		t.Helper()
		w := call(s, "PUT", path, body, admin, csrf)
		if w.Code != 200 || strings.Contains(w.Body.String(), "private") {
			t.Fatal(w.Code, w.Body)
		}
		return w.Body.String()
	}
	syncNow := func() {
		t.Helper()
		v, err := s.alasSettingsSnapshot()
		if err != nil {
			t.Fatal(err)
		}
		s.syncRelays(t.Context(), v)
	}
	request(enable)
	syncNow()
	mu.Lock()
	if fields["Demo"] != "provider: null" || fields["Shared"] != original {
		t.Error("overwrote a running or manual configuration")
	}
	running = false
	mu.Unlock()
	syncNow()
	var cfg struct {
		Provider, URL string
		Data          map[string]string
	}
	mu.Lock()
	raw := fields["Demo"]
	mu.Unlock()
	if err := yaml.Unmarshal([]byte(raw), &cfg); err != nil || cfg.Provider != "custom" || cfg.URL != "http://scrcpygate:5000"+relayPath || cfg.Data["token"] == "" {
		t.Fatal("invalid custom configuration", err)
	}
	token := cfg.Data["token"]
	post := func(title, secret string, code int) {
		t.Helper()
		body, _ := json.Marshal(M{"token": secret, "title": title, "content": "ScriptError"})
		w := call(s, "POST", relayPath, string(body), "", "")
		if w.Code != code || strings.Contains(w.Body.String(), secret) {
			t.Fatal(w.Code, w.Body)
		}
	}
	post("Alas <Demo> crashed", strings.Repeat("a", 43), 403)
	post("Alas <Demo> campaign finished", token, 200)
	post("Alas <Demo> crashed", token, 200)
	post("Alas <Demo> crashed", token, 200)
	var notices, queued int
	if err := db.QueryRow("SELECT count(*) FROM user_notifications WHERE kind='alas_message' AND json_extract(data_json,'$.device')='Phone'").Scan(&notices); err != nil || notices != 4 {
		t.Fatal("inbox", notices, err)
	}
	if err := db.QueryRow("SELECT count(*) FROM push_deliveries WHERE event='alas_error' AND username='admin' AND data_json LIKE '%Phone · Demo · ScriptError%'").Scan(&queued); err != nil || queued != 1 {
		t.Fatal("queue", queued, err)
	}
	var state relayRecord
	if err := json.Unmarshal([]byte(db.Setting("alas_relay:shared", "")), &state); err != nil || state.State != "manual" {
		t.Fatal(state, err)
	}
	request(`{"enabled":true,"origin":"http://scrcpygate:5000","replace":"Shared","revision":"` + state.Revision + `"}`)
	syncNow()
	mu.Lock()
	if fields["Shared"] == original || fields["Shared"] == raw {
		t.Error("missing independent relay")
	}
	fields["Demo"] = "provider: manually-changed"
	mu.Unlock()
	if strings.Contains(request(`{"enabled":false}`), token) {
		t.Fatal("token disclosed")
	}
	post("Alas <Demo> crashed", token, 403)
	syncNow()
	mu.Lock()
	defer mu.Unlock()
	if fields["Shared"] != original || fields["Demo"] != "provider: manually-changed" {
		t.Fatal("restore changed a manual edit or lost the original")
	}
}
