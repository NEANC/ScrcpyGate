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

// TestRuntimeMatchesAndFields verifies exact address matching, manual grant preservation and field scoping.
func TestRuntimeMatchesAndFields(t *testing.T) {
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	user, k := addViewer(t, s)
	if e := db.Provision(); e != nil {
		t.Fatal(e)
	}
	var restarts atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Alas-Gyre-Token") != "test-runtime" {
			w.WriteHeader(401)
			return
		}
		name := r.URL.Query().Get("config")
		switch strings.TrimPrefix(r.URL.Path, "/api/gyre/") {
		case "configs":
			fmt.Fprint(w, `{"configs":["Demo","Loop"]}`)
		case "config":
			addr := "host.test:5555"
			if name == "Loop" {
				addr = "127.0.0.1:5555"
			}
			json.NewEncoder(w).Encode(M{"config": name, "data": M{"Alas": M{"Emulator": M{"Serial": addr}}}})
		case "config-fields", "config-fields/validate":
			fmt.Fprint(w, `{"config":"Demo","ok":true,"revision":"r","fields":[{"id":"task"}],"valid":true,"token":"hidden"}`)
		case "status":
			fmt.Fprintf(w, `{"config":%q,"ok":true,"status":"idle"}`, name)
		case "restart":
			restarts.Add(1)
			fmt.Fprint(w, `{"ok":true}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer up.Close()
	token, e := db.Seal("v1:", "test-runtime")
	if e != nil {
		t.Fatal(e)
	}
	if e = db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL, "alas_token": token}); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec("INSERT INTO devices(id,name,address,created_at) VALUES('raw-id','desk','HOST.test:5555','')"); e != nil {
		t.Fatal(e)
	}
	for i := 0; i < 2; i++ {
		w := call(s, "POST", "/api/admin/alas/auto-bind", "{}", admin, key)
		var result M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result["ok"] != true || len(result["created"].([]any)) != 1-i || !strings.Contains(w.Body.String(), "loopback") || strings.Contains(w.Body.String(), "raw-id") {
			t.Fatal(w.Code, w.Body)
		}
	}
	device := db.PublicID("raw-id")
	if code, e := s.saveGrant(grant{User: "viewer", Name: "Demo", Device: &device, View: true}); code != 200 {
		t.Fatal(code, e)
	}
	path := "/api/alas/config-fields"
	query := "?device_id=" + device + "&config=Demo"
	if w := call(s, "GET", path+query, "", user, k); w.Code != 200 || strings.Contains(w.Body.String(), "hidden") {
		t.Fatal(w.Code, w.Body)
	}
	data := `{"revision":"r","changes":{"task":true}}`
	if w := call(s, "PUT", path+query, data, user, k); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call(s, "POST", path+"/validate"+query, data, admin, key); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call(s, "GET", path+query+"&config=Loop", "", user, k); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	v, _ := s.runtimeSettings()
	s.checkRuntimeHealth(t.Context(), v, map[string]string{"Demo": "running"})
	if restarts.Load() != 1 {
		t.Fatal("restarted intentionally idle task", restarts.Load())
	}
}
