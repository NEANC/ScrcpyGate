package api

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestAccessAdministration checks self-ban confirmation, socket withdrawal and scoped export.
func TestAccessAdministration(t *testing.T) {
	s, db := fixture(t)
	sid, k := adminSession(t, s)
	op := func(method, path, data string, code int) M {
		t.Helper()
		w := call(s, method, "/api/admin/"+path, data, sid, k)
		var out M
		if w.Code != code || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatal(path, w.Code, w.Body)
		}
		return out
	}
	op("POST", "ip-bans", `{"ip":"192.0.2.1","preset":"1h"}`, 409)
	op("POST", "ip-bans", `{"ip":"127.0.0.1","preset":"1h"}`, 400)
	p := &page{ip: "192.0.2.23", device: "d", revoked: make(chan struct{})}
	s.live.register(p)
	defer s.live.unregister(p)
	if op("POST", "ip-bans", `{"ip":"192.0.2.23","preset":"1h"}`, 200)["closed_connections"] != float64(1) {
		t.Fatal("open socket")
	}
	if len(op("GET", "ip-bans", "", 200)["items"].([]any)) != 1 {
		t.Fatal("list")
	}
	r := httptest.NewRequest("GET", "http://localhost/login?sensitive=123", nil)
	r.RemoteAddr = "192.0.2.23:3223"
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal(w.Code)
	}
	result := op("GET", "access/summary?ban_state=active", "", 200)
	if result["stats"].(M)["denied_ban"] != float64(1) || result["items"].([]any)[0].(M)["geo_lookup_status"] != "private" {
		t.Fatal(result)
	}
	if stats := result["stats"].(M); stats["sampled"] != false || stats["dropped"] != float64(0) {
		t.Fatal("unavailable sample details", stats)
	}
	if _, err := db.Exec(`INSERT INTO access_ip_summary(bucket_ts,source_ip,first_seen_ts,last_seen_ts,dropped) VALUES(unixepoch()/3600*3600,'',unixepoch(),unixepoch(),3)`); err != nil {
		t.Fatal(err)
	}
	stats := op("GET", "access/summary", "", 200)["stats"].(M)
	if stats["sampled"] != true || stats["dropped"] != nil || stats["dropped_in_overlapping_hours"] != float64(3) || stats["drop_count_scope"] != "overlapping_hours" {
		t.Fatal("missing dropped requests", stats)
	}
	out := op("POST", "access/export", `{"source_ip":"192.0.2.23","format":"json"}`, 200)
	raw, _ := json.Marshal(out)
	if out["exported_count"] != float64(1) || strings.Contains(string(raw), "sensitive") {
		t.Fatal(out)
	}
	op("DELETE", "ip-bans/192.0.2.23", "", 200)
	if len(op("GET", "ip-bans/192.0.2.23/events", "", 200)["items"].([]any)) != 2 {
		t.Fatal("events")
	}
	if op("GET", "access/records?decision=deny_ban", "", 200)["items"].([]any)[0].(M)["status"] != float64(403) {
		t.Fatal("decision")
	}
}
