package api

import (
	"encoding/json"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

// TestAccessAdministration checks self-ban confirmation, socket withdrawal and scoped export.
func TestAccessAdministration(t *testing.T) {
	s, db := fixture(t)
	if got := s.db.Setting("access_log_enabled", ""); got != "false" {
		t.Fatalf("access detail default = %q, want false", got)
	}
	if err := db.Save(map[string]string{"access_log_enabled": "true"}); err != nil {
		t.Fatal(err)
	}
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
	if w := call(s, "GET", "/api/admin/access/summary", "", sid, k); w.Code != 404 {
		t.Fatalf("summary endpoint still available: %d", w.Code)
	}
	if w := call(s, "GET", "/api/admin/access/hints", "", sid, k); w.Code != 404 {
		t.Fatalf("hints endpoint still available: %d", w.Code)
	}
	op("DELETE", "ip-bans/192.0.2.23", "", 200)
	if len(op("GET", "ip-bans/192.0.2.23/events", "", 200)["items"].([]any)) != 2 {
		t.Fatal("events")
	}
	records := op("GET", "access/records?decision=deny_ban", "", 200)
	if records["items"].([]any)[0].(M)["status"] != float64(403) || records["stats"] != nil || records["hints"] != nil {
		t.Fatal("decision")
	}
	export := op("POST", "access/export", `{"source_ip":"192.0.2.23","status_class":"4xx"}`, 200)
	rows := export["records"].([]any)
	if len(rows) != 1 || rows[0].(M)["status"] != float64(403) || export["exported_count"] != float64(1) || export["truncated"] != false {
		t.Fatalf("unexpected export: %v", export)
	}
	// A historical window must not fall back to the most recent month.
	if op("POST", "access/export", `{"from_ts":1700000000,"to_ts":1700003600}`, 200)["exported_count"] != float64(0) {
		t.Fatal("access export ignored the selected time range")
	}
	if w := call(s, "POST", "/api/admin/access/export", "{}", sid, ""); w.Code != 400 {
		t.Fatalf("export without CSRF token: %d", w.Code)
	}
}

// TestAccessRecordCursorPagesDistinctRows checks direct detail lookup continues from its last row.
func TestAccessRecordCursorPagesDistinctRows(t *testing.T) {
	s, db := fixture(t)
	if err := db.Save(map[string]string{"access_log_enabled": "true"}); err != nil {
		t.Fatal(err)
	}
	for i := int64(1); i <= 3; i++ {
		if _, err := db.Exec("INSERT INTO access_records(ts,source_ip,route_template,status) VALUES(?,?,?,?)", time.Now().Unix()-i, "192.0.2.1", "/", 200); err != nil {
			t.Fatal(err)
		}
	}
	sid, key := adminSession(t, s)
	read := func(cursor string) M {
		t.Helper()
		w := call(s, "GET", "/api/admin/access/records?from_ts=0&limit=1"+cursor, "", sid, key)
		var result M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || len(result["items"].([]any)) != 1 {
			t.Fatal(w.Code, w.Body)
		}
		return result
	}
	first := read("")
	cursor := strconv.FormatFloat(first["page"].(M)["next_before_id"].(float64), 'f', 0, 64)
	second := read("&before_id=" + cursor)
	firstID := first["items"].([]any)[0].(M)["id"].(float64)
	secondID := second["items"].([]any)[0].(M)["id"].(float64)
	if firstID <= secondID {
		t.Fatalf("cursor repeated or reordered rows: first=%v second=%v", firstID, secondID)
	}
}
