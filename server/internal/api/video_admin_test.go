package api

import (
	"encoding/json"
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
	a, b := load("quality"), load("site")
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
