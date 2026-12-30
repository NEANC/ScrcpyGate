package api

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestRuntimeEditor checks page-bound optimistic writes, inheritance and stale edits.
func TestRuntimeEditor(t *testing.T) {
	s, db := fixture(t)
	sid, k := adminSession(t, s)
	load := func(area string) M {
		t.Helper()
		w := call(s, "GET", "/api/admin/video/runtime?area="+area, "", sid, k)
		var v M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil || len(v["fields"].([]any)) == 0 {
			t.Fatal(w.Code, w.Body)
		}
		return v
	}
	save := func(doc M, values M, status int) {
		t.Helper()
		raw, _ := json.Marshal(M{"revision": doc["revision"], "values": values})
		w := call(s, "PUT", "/api/admin/video/runtime?area="+doc["area"].(string), string(raw), sid, k)
		if w.Code != status {
			t.Fatal(status, w.Code, w.Body)
		}
	}
	if _, err := db.Exec(`INSERT OR REPLACE INTO settings(key,value) VALUES('runtime_options_v1','{"unknown_setting":"unsupported","max_mbps":4}')`); err != nil {
		t.Fatal(err)
	}
	if values := load("")["values"].(M); len(values) != 1 || values["max_mbps"] != float64(4) {
		t.Fatal("unrecognized settings in editor", values)
	}
	a, b := load("quality"), load("site")
	fields := map[string]M{}
	for _, raw := range a["fields"].([]any) {
		field := raw.(M)
		fields[field["name"].(string)] = field
	}
	for _, name := range []string{"probe_timeout", "VIDEO_QUEUE_SOFT_LIMIT", "VIDEO_RESET_COOLDOWN"} {
		if fields[name]["advanced"] != true {
			t.Fatalf("%s should stay available as an advanced setting", name)
		}
	}
	save(a, M{"probe_timeout": float64(6)}, 200)
	if s.cfg.Int("probe_timeout", 0) != 6 {
		t.Fatal("advanced runtime setting was not applied")
	}
	a = load("quality")
	save(a, M{"unknown_setting": "unsupported"}, 422)
	if len(b["diagnostics"].([]any)) < 4 || len(a["diagnostics"].([]any)) != 0 {
		t.Fatal("site deployment diagnostics")
	}
	save(a, M{"VIDEO_QUEUE_MAXSIZE": 8, "VIDEO_QUEUE_SOFT_LIMIT": 9}, 422)
	save(b, M{"SG_RTC_ENABLED": true}, 422)
	save(a, M{"max_mbps": 2.5}, 200)
	save(a, M{}, 409)
	save(b, M{"site_title": "试用"}, 200)
	if s.cfg.Rate("max_mbps", 0) != 2500000 || s.cfg.String("site_title", "") != "试用" || db.Setting("runtime_options_v1", "") == "" {
		t.Fatal("lost override")
	}
	for _, v := range []any{0.49, 1000.1, "10"} {
		save(load("quality"), M{"SG_AUTO_UPLINK_MBPS": v}, 422)
	}
	for _, v := range []float64{0.5, 1000, 12.5} {
		save(load("quality"), M{"SG_AUTO_UPLINK_MBPS": v}, 200)
		if s.cfg.Rate("SG_AUTO_UPLINK_MBPS", 0) != int(v*1e6) {
			t.Fatal("budget not applied", v)
		}
	}
	user, csrf := addViewer(t, s)
	if w := call(s, "PUT", "/api/admin/video/runtime?area=quality", `{"values":{"SG_AUTO_UPLINK_MBPS":5}}`, user, csrf); w.Code != 403 {
		t.Fatal(w.Code)
	}
	if w := call(s, "POST", "/api/admin/settings/reset", "{}", sid, k); w.Code != 200 || db.Setting("video_bandwidth_preset", "") != "auto" {
		t.Fatal("site reset changed the network mode")
	}
}

// TestProjectionPreset360p verifies creation, reload and use at the advertised lower bound.
func TestProjectionPreset360p(t *testing.T) {
	s, _ := fixture(t)
	sid, k := adminSession(t, s)
	const path = "/api/admin/video/presets"
	draft := `{"name":"small","width":640,"height":360,"fps":30,"bitrate":1}`
	for _, size := range []string{"639", "1921"} {
		if w := call(s, "POST", path, strings.Replace(draft, "640", size, 1), sid, k); w.Code != 400 {
			t.Fatalf("unexpected response for %s: %d", size, w.Code)
		}
	}
	if w := call(s, "POST", path, draft, sid, k); w.Code != 200 {
		t.Fatalf("640x360: %d %s", w.Code, w.Body)
	}
	if w := call(s, "PUT", "/api/admin/video", `{"enabled_presets":["small"],"default_preset_id":"small","max_size_limit":640}`, sid, k); w.Code != 200 {
		t.Fatalf("select: %d %s", w.Code, w.Body)
	}
	q, err := s.loadQuality("")
	if err != nil || q.def != "small" || q.defaults.Size != 640 || q.full != "" {
		t.Fatalf("reloaded %q, size %d, fullscreen %q, err %v", q.def, q.defaults.Size, q.full, err)
	}
	portrait := `{"name":"small","width":360,"height":640,"fps":30,"bitrate":1}`
	if w := call(s, "PUT", path+"/small", portrait, sid, k); w.Code != 200 {
		t.Fatalf("360x640: %d %s", w.Code, w.Body)
	}
	if catalog.Video["min_preset_max_size"] != float64(640) {
		t.Fatal("catalog must advertise 360p")
	}
}

// TestPresetEditor covers custom CRUD, reserved defaults and the no-stream restart path.
func TestPresetEditor(t *testing.T) {
	s, _ := fixture(t)
	sid, k := adminSession(t, s)
	op := func(method, path, body string, status int) M {
		t.Helper()
		w := call(s, method, "/api/admin/video/"+path, body, sid, k)
		var v M
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatal(w.Code, w.Body)
		}
		return v
	}
	draft := `{"name":"desk","width":1280,"height":720,"fps":30,"bitrate":2.75}`
	id := op("POST", "presets", draft, 200)["preset"].(M)["id"].(string)
	op("PUT", "presets/"+id, draft, 200)
	op("POST", "presets/"+id+"/reset", "{}", 400)
	op("POST", "presets/balanced/reset", "{}", 200)
	op("DELETE", "presets/"+id, "", 200)
	op("DELETE", "presets/"+id, "", 404)
	status := op("GET", "status", "", 200)["status"].(M)
	if status["recovery"] != "等待视频流" || status["parseFailures"] != float64(0) || status["error"] != "" {
		t.Fatal(status)
	}
	if op("POST", "restart", "{}", 200)["ok"] != true {
		t.Fatal("restart")
	}
}
