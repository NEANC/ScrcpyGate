package api

import (
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"strings"
	"sync/atomic"
	"testing"
)

// TestHTTPFailuresDoNotCreateAuditAlerts checks route failures have no alert pipeline.
func TestHTTPFailuresDoNotCreateAuditAlerts(t *testing.T) {
	s, db := fixture(t)
	sid, key := adminSession(t, s)
	w := call(s, "GET", "/api/admin/ip-bans/not-an-ip/events", "", sid, key)
	if w.Code != 400 {
		t.Fatal(w.Code)
	}
	call(s, "GET", "/api/admin/unknown", "", sid, key)
	if w = call(s, "GET", "/api/admin/alerts", "", sid, key); w.Code != 404 {
		t.Fatalf("alert endpoint still available: %d", w.Code)
	}
	w = call(s, "GET", "/api/admin/dashboard/snapshot", "", sid, key)
	var dashboard M
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &dashboard) != nil {
		t.Fatal(w.Code)
	}
	if dashboard["alerts"] != nil {
		t.Fatal("dashboard still returns audit alerts")
	}
	if !s.events.Barrier(t.Context()) || audit.Verify(t.Context(), db)["ok"] != true {
		t.Fatal("integrity")
	}
}

// TestDashboardAndAudit exercises the admin gate, log barrier, alert resolution and integrity check.
func TestDashboardAndAudit(t *testing.T) {
	s, db := fixture(t)
	sid, key := adminSession(t, s)
	user, _ := addViewer(t, s)
	for _, path := range []string{"dashboard/snapshot", "overview", "overview/alas", "logs", "logs/facets"} {
		if w := call(s, "GET", "/api/admin/"+path, "", user, ""); w.Code != 403 {
			t.Fatal(path, w.Code)
		}
	}
	s.events.Write(audit.Event{Action: "mirror_start", User: "viewer", Method: "POST", Status: 403})
	read := func(method, path, payload string) M {
		t.Helper()
		w := call(s, method, "/api/admin/"+path, payload, sid, key)
		var result M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || strings.Contains(w.Body.String(), "password_hash") {
			t.Fatal(path, w.Code, w.Body)
		}
		return result
	}
	doc := read("GET", "dashboard/snapshot?runtime=1", "")
	if doc["updated_at"] == nil || len(doc["users"].([]any)) != 2 || doc["alas"].(M)["enabled"] != false {
		t.Fatal(doc)
	}
	if doc["logging_health"].(M)["format"] != "json" || doc["users"].([]any)[0].(M)["must_change_password"] != float64(0) {
		t.Fatal("dashboard contract")
	}
	logs := read("GET", "logs?category=dev&actor=viewer", "")
	meta := logs["logs"].([]any)[0].(M)["metadata"].(M)
	if meta["http_method"] != "POST" || meta["http_status_code"] != float64(403) {
		t.Fatal("event context", meta)
	}
	if logs["page"].(M)["total"] != float64(1) {
		t.Fatal(logs)
	}
	if logs["summary"] != nil {
		t.Fatal("audit analysis summary is still present")
	}
	id := logs["logs"].([]any)[0].(M)["event_id"].(string)
	if read("GET", "logs/"+id, "")["event"].(M)["metadata"] == nil {
		t.Fatal("metadata")
	}
	if read("POST", "logs/export", `{"format":"json","actor":"viewer","category":"dev"}`)["exported_count"] != float64(1) {
		t.Fatal("export")
	}
	// Browser filters carry epoch seconds as JSON numbers, including both range boundaries.
	ts := logs["logs"].([]any)[0].(M)["ts"]
	body, err := json.Marshal(M{"format": "json", "actor": "viewer", "category": "dev", "from_ts": ts, "to_ts": ts})
	if err != nil {
		t.Fatal(err)
	}
	if out := read("POST", "logs/export", string(body)); out["exported_count"] != float64(1) || out["events"].([]any)[0].(M)["event_id"] != id {
		t.Fatal("time-filtered audit export", out)
	}
	if out := read("POST", "logs/integrity-check", "{}"); out["ok"] != true {
		t.Fatal(out)
	}
	if _, e := db.Exec("UPDATE audit_log SET detail='edit' WHERE event_id=?", id); e != nil {
		t.Fatal(e)
	}
	if read("POST", "logs/integrity-check", "{}")["error"] != "event_hash_mismatch" {
		t.Fatal("missed changed row")
	}
}

// TestALASOverviewReusesPollingStatusAndRefreshesOnDemand separates automatic polling from live refresh.
func TestALASOverviewReusesPollingStatusAndRefreshesOnDemand(t *testing.T) {
	s, db := fixture(t)
	sid, _ := adminSession(t, s)
	var visits atomic.Int32
	up := serveALAS(t, testALAS{names: []string{"Demo", "Unbound"}, visit: func() { visits.Add(1) }})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL}); err != nil {
		t.Fatal(err)
	}
	if code, detail := s.saveGrant(grant{User: "admin", Name: "Demo"}); code != 200 {
		t.Fatal(code, detail)
	}
	w := call(s, "GET", "/api/admin/dashboard/snapshot?runtime=0", "", sid, "")
	if w.Code != 200 || visits.Load() != 0 {
		t.Fatalf("light dashboard request contacted ALAS: calls %d, response %s", visits.Load(), w.Body)
	}
	call(s, "GET", "/api/admin/overview/alas?runtime=1", "", sid, "")
	if visits.Load() == 0 {
		t.Fatal("live refresh did not contact ALAS")
	}
	checked := visits.Load()
	w = call(s, "GET", "/api/admin/overview/alas", "", sid, "")
	var cached M
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &cached) != nil || visits.Load() != checked {
		t.Fatalf("automatic poll opened another status session: calls %d -> %d, response %s", checked, visits.Load(), w.Body)
	}
	statuses, ok := cached["config_statuses"].([]any)
	var checkedAt float64
	if ok && len(statuses) == 2 {
		status, valid := statuses[0].(map[string]any)
		if valid {
			checkedAt, _ = status["checked_at"].(float64)
		}
	}
	if latest, _ := cached["checked_at"].(float64); checkedAt <= 0 || latest < checkedAt || len(statuses) != 2 {
		t.Fatalf("cached status did not include its check time: %#v", cached["config_statuses"])
	}
	w = call(s, "GET", "/api/admin/overview/alas?runtime=1", "", sid, "")
	if w.Code != 200 || visits.Load() <= checked {
		t.Fatalf("live refresh reused cached ALAS status: calls %d -> %d, response %s", checked, visits.Load(), w.Body)
	}
	checked = visits.Load()
	if err := db.Save(map[string]string{"alas_enabled": "false"}); err != nil {
		t.Fatal(err)
	}
	w = call(s, "GET", "/api/admin/overview/alas", "", sid, "")
	var disabled M
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &disabled) != nil || len(disabled["remote_configs"].([]any)) != 0 || visits.Load() != checked {
		t.Fatalf("disabled ALAS reused cached remote status: calls %d, response %s", visits.Load(), w.Body)
	}
	w = call(s, "GET", "/api/admin/overview/alas", "", sid, "")
	if w.Code != 200 || visits.Load() != checked {
		t.Fatalf("disabled dashboard poll contacted ALAS: calls %d -> %d", checked, visits.Load())
	}
	if err := db.Save(map[string]string{"alas_enabled": "true"}); err != nil {
		t.Fatal(err)
	}
	w = call(s, "GET", "/api/admin/overview/alas", "", sid, "")
	var reenabled M
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &reenabled) != nil || len(reenabled["remote_configs"].([]any)) != 0 || visits.Load() != checked {
		t.Fatalf("re-enabled ALAS reused pre-disable status: calls %d, remote %#v, response %s", visits.Load(), reenabled["remote_configs"], w.Body)
	}
}

// TestDisabledAlasIsHiddenAndCanBeEnabledDynamically checks workbench visibility and runtime gating.
func TestDisabledAlasIsHiddenAndCanBeEnabledDynamically(t *testing.T) {
	s, db := fixture(t)
	sid, _ := adminSession(t, s)
	var requests atomic.Int32
	runtime := serveALAS(t, testALAS{password: "demo-token", names: []string{"demo"}, visit: func() { requests.Add(1) }})
	defer runtime.Close()
	if err := db.Provision(); err != nil {
		t.Fatal(err)
	}
	token, err := db.Seal("a1:", "demo-token")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Save(map[string]string{"alas_base_url": runtime.URL, "alas_password": token}); err != nil {
		t.Fatal(err)
	}

	workbench := call(s, "GET", "/api/workbench/snapshot", "", sid, "")
	var snapshot M
	if workbench.Code != 200 || json.Unmarshal(workbench.Body.Bytes(), &snapshot) != nil || snapshot["alas_enabled"] != false {
		t.Fatal(workbench.Code, workbench.Body)
	}
	if got := call(s, "GET", "/api/admin/overview/alas?runtime=1", "", sid, ""); got.Code != 200 || requests.Load() != 0 {
		t.Fatal(got.Code, requests.Load(), got.Body)
	}

	if err := db.Save(map[string]string{"alas_enabled": "true"}); err != nil {
		t.Fatal(err)
	}
	workbench = call(s, "GET", "/api/workbench/snapshot", "", sid, "")
	if workbench.Code != 200 || json.Unmarshal(workbench.Body.Bytes(), &snapshot) != nil || snapshot["alas_enabled"] != true {
		t.Fatal(workbench.Code, workbench.Body)
	}
	if got := call(s, "GET", "/api/admin/overview/alas?runtime=1", "", sid, ""); got.Code != 200 || requests.Load() == 0 {
		t.Fatal(got.Code, requests.Load(), got.Body)
	}
}
