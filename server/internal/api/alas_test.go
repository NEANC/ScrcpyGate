package api

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
)

// TestNativeSetup verifies password isolation, redaction and passwordless private deployments.
func TestNativeSetup(t *testing.T) {
	s, db := fixture(t)
	if e := db.Provision(); e != nil {
		t.Fatal(e)
	}
	admin, csrf := adminSession(t, s)
	up := serveALAS(t, testALAS{password: "private 中文", names: []string{"Demo", "../bad", "template-hidden"}})
	defer up.Close()
	other := serveALAS(t, testALAS{password: "private 中文", names: []string{"Other"}})
	defer other.Close()
	anon := serveALAS(t, testALAS{names: []string{"Demo"}})
	defer anon.Close()
	form := serveALAS(t, testALAS{prompt: M{"inputs": []M{{"type": "text", "name": "password"}}}})
	defer form.Close()
	offline := serveALAS(t, testALAS{})
	offline.Close()
	for _, tc := range []struct {
		method, path, data string
		code               int
		want               string
	}{
		{"GET", "", "", 200, `"password_set":false`},
		{"POST", "/check", fmt.Sprintf(`{"base_url":%q}`, up.URL), 200, "password_required"},
		{"POST", "/check", fmt.Sprintf(`{"base_url":%q,"password":"wrong"}`, up.URL), 200, "password_invalid"},
		{"POST", "/check", fmt.Sprintf(`{"base_url":%q}`, form.URL), 200, "protocol_error"},
		{"POST", "/check", fmt.Sprintf(`{"base_url":%q}`, offline.URL), 200, "unreachable"},
		{"PUT", "", fmt.Sprintf(`{"enabled":true,"base_url":%q,"password":"wrong"}`, up.URL), 400, "password_invalid"},
		{"PUT", "", fmt.Sprintf(`{"enabled":true,"base_url":%q,"password":"private 中文"}`, up.URL), 200, `"password_set":true`},
		{"GET", "", "", 200, `"connection_state":"connected"`},
		{"GET", "/configs", "", 200, `"remote_configs":["Demo"]`},
		{"POST", "/check", fmt.Sprintf(`{"base_url":%q}`, other.URL), 200, "password_required"},
		{"PUT", "", fmt.Sprintf(`{"base_url":%q}`, other.URL), 400, ""},
		{"POST", "/check", "{}", 200, `"state":"connected"`},
		{"PUT", "", fmt.Sprintf(`{"base_url":%q,"clear_password":true}`, anon.URL), 200, `"password_set":false`},
		{"GET", "/configs", "", 200, `"remote_configs":["Demo"]`},
	} {
		w := call(s, tc.method, "/api/admin/alas"+tc.path, tc.data, admin, csrf)
		if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.want) || strings.Contains(w.Body.String(), "private") {
			t.Fatal(tc.path, w.Code, w.Body)
		}
		if strings.Contains(db.Setting("alas_password", ""), "private") {
			t.Fatal("password stored in plaintext")
		}
	}
	for suffix, want := range map[string]string{"": "Demo", "?config=missing": "missing"} {
		w := call(s, "GET", "/api/admin/alas"+suffix, "", admin, csrf)
		var result struct {
			Status struct{ Config, Status string }
		}
		if json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Status.Config != want || (result.Status.Status == "idle") != (want == "Demo") {
			t.Fatal("invalid overview selection", w.Body)
		}
	}
	for _, path := range []string{"/alas/embed/", "/alas/embed/proxy/", "/alas/gateway", "/api/admin/alas/runtime-package", "/api/admin/alas/features"} {
		if w := call(s, "GET", path, "", admin, csrf); w.Code != 404 {
			t.Fatal(path, w.Code)
		}
	}
}

// TestConcurrentALASChanges rejects overlapping commands for the same native configuration.
func TestConcurrentALASChanges(t *testing.T) {
	s, db := fixture(t)
	admin, csrf := adminSession(t, s)
	up := serveALAS(t, testALAS{names: []string{"Demo", "Beta"}})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL}); err != nil {
		t.Fatal(err)
	}
	v, _ := s.alasSettingsSnapshot()
	err := v.client.Control(t.Context(), "Demo", "stop", func() bool {
		w := call(s, "PUT", "/api/alas/config-fields?config=Demo&task=Alas", `{"changes":{"bad":"no"},"revision":"outdated"}`, admin, csrf)
		if w.Code != 409 {
			t.Errorf("concurrent edit %d", w.Code)
		}
		if err := v.client.Control(t.Context(), "Demo", "stop", nil); err == nil {
			t.Error("second control was accepted")
		}
		if err := v.client.Control(t.Context(), "Beta", "stop", nil); err != nil {
			t.Error(err)
		}
		return true
	})
	if err != nil {
		t.Fatal(err)
	}
}

// TestLocalALASSettings lets administrators repair a broken connection without probing it.
func TestLocalALASSettings(t *testing.T) {
	s, db := fixture(t)
	if err := db.Provision(); err != nil {
		t.Fatal(err)
	}
	admin, _ := adminSession(t, s)
	var visits atomic.Int32
	up := serveALAS(t, testALAS{visit: func() { visits.Add(1) }})
	defer up.Close()
	sealed, err := db.Seal("a1:", "private test password")
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL, "alas_password": sealed}); err != nil {
		t.Fatal(err)
	}
	w := call(s, "GET", "/api/admin/alas?settings=1", "", admin, "")
	var data struct{ Settings M }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &data) != nil || visits.Load() != 0 ||
		data.Settings["base_url"] != up.URL || data.Settings["password_set"] != true || data.Settings["password_key"] == nil ||
		strings.Contains(w.Body.String(), sealed) || strings.Contains(w.Body.String(), "private test password") {
		t.Fatalf("local settings: HTTP %d, remote visits %d", w.Code, visits.Load())
	}
}

// TestOverviewLoginFailure checks that a rejected credential is not retried per assignment.
func TestOverviewLoginFailure(t *testing.T) {
	s, db := fixture(t)
	admin, _ := adminSession(t, s)
	var attempts atomic.Int32
	up := serveALAS(t, testALAS{password: "changed", visit: func() { attempts.Add(1) }})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL}); err != nil {
		t.Fatal(err)
	}
	if code, detail := s.saveGrant(grant{User: "admin", Name: "Demo"}); code != 200 {
		t.Fatal(code, detail)
	}
	for _, path := range []string{"/api/admin/alas", "/api/admin/overview/alas?runtime=1"} {
		attempts.Store(0)
		w := call(s, "GET", path, "", admin, "")
		if w.Code != 200 || attempts.Load() != 1 || !strings.Contains(w.Body.String(), "Demo") {
			t.Errorf("%s status %d, login attempts %d", path, w.Code, attempts.Load())
		}
	}
}

// TestSingleConfigRefreshSkipsCatalogDiscovery checks one remote instance without opening a full catalog session.
func TestSingleConfigRefreshSkipsCatalogDiscovery(t *testing.T) {
	s, db := fixture(t)
	admin, _ := adminSession(t, s)
	var visits atomic.Int32
	up := serveALAS(t, testALAS{names: []string{"Demo", "Beta"}, visit: func() { visits.Add(1) }})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL}); err != nil {
		t.Fatal(err)
	}
	if code, detail := s.saveGrant(grant{User: "admin", Name: "Demo"}); code != 200 {
		t.Fatal(code, detail)
	}
	w := call(s, "GET", "/api/admin/alas?config=Demo&refresh=1", "", admin, "")
	var result struct {
		Status struct{ Config string }
		Users  []any
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || visits.Load() != 1 || result.Users != nil || result.Status.Config != "Demo" {
		t.Fatalf("single config refresh opened %d sessions, status %d: %s", visits.Load(), w.Code, w.Body.String())
	}
}

// TestALASStatusCacheSharesRecentResult keeps repeated polling off the remote WebUI.
func TestALASStatusCacheSharesRecentResult(t *testing.T) {
	s, db := fixture(t)
	var visits atomic.Int32
	up := serveALAS(t, testALAS{names: []string{"Demo"}, visit: func() { visits.Add(1) }})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL}); err != nil {
		t.Fatal(err)
	}
	v, err := s.alasSettingsSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	first := s.cachedAlasStatus(t.Context(), v, "Demo")
	second := s.cachedAlasStatus(t.Context(), v, "Demo")
	if first["status"] != second["status"] || visits.Load() != 1 {
		t.Fatalf("status calls opened %d sessions", visits.Load())
	}
}

// TestALASRefreshBypassesStatusCache checks both manual entry points after a cached status.
func TestALASRefreshBypassesStatusCache(t *testing.T) {
	s, db := fixture(t)
	sid, _ := adminSession(t, s)
	var visits atomic.Int32
	up := serveALAS(t, testALAS{names: []string{"Demo"}, visit: func() { visits.Add(1) }})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL, "alas_current_config": "Demo"}); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		path  string
		calls int32
	}{
		{"/api/alas/status?config=Demo", 1},
		{"/api/alas/status?config=Demo", 1},
		{"/api/alas/status?config=Demo&refresh=1", 2},
		{"/api/admin/alas?refresh=1", 4},
		{"/api/admin/alas?config=Demo&refresh=1", 5},
		{"/api/alas/status?config=Demo", 5},
	} {
		w := call(s, "GET", step.path, "", sid, "")
		if w.Code != 200 || visits.Load() != step.calls {
			t.Fatalf("%s returned %d, got %d sessions, want %d", step.path, w.Code, visits.Load(), step.calls)
		}
	}
}

// TestOverviewTimeout keeps unchecked entries distinct from confirmed failures.
func TestOverviewTimeout(t *testing.T) {
	s, db := fixture(t)
	up := serveALAS(t, testALAS{names: []string{"Demo"}})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL}); err != nil {
		t.Fatal(err)
	}
	v, _ := s.alasSettingsSnapshot()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	states := s.configStatuses(ctx, v, M{"config": "Demo", "status": "idle", "ok": true}, []string{"Demo", "Other"})
	if states[0]["status"] != "idle" || states[1]["status"] != "unknown" || states[1]["error"] != nil {
		t.Fatal(states)
	}
	if st := s.configStatuses(t.Context(), v, nil, []string{"Other"})[0]; st["status"] != "disconnected" {
		t.Fatal(st)
	}
}

// TestALASEditorRequests counts native sessions with two idle instances and a warm cache.
func TestALASEditorRequests(t *testing.T) {
	s, db := fixture(t)
	sid, csrf := adminSession(t, s)
	var visits atomic.Int32
	up := serveALAS(t, testALAS{names: []string{"Demo", "Other"}, visit: func() { visits.Add(1) }})
	defer up.Close()
	if err := db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL, "alas_current_config": "Demo"}); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		method, path, body, want string
		opens                    int32
	}{
		{"PUT", "/api/admin/alas", fmt.Sprintf(`{"base_url":%q,"enabled":true}`, up.URL), `"remote_configs":["Demo","Other"]`, 3},
		{"PUT", "/api/admin/alas", `{"hidden_webui_menus":["Update"]}`, `"hidden_webui_menus":["Update"]`, 0},
		{"GET", "/api/admin/overview/alas", "", `"config":"Other"`, 0},
		{"GET", "/api/alas/status?config=Demo", "", `"config":"Demo"`, 0},
		{"GET", "/api/admin/alas?refresh=1", "", `"hidden_webui_menus":["Update"]`, 3},
	} {
		visits.Store(0)
		w := call(s, step.method, step.path, step.body, sid, csrf)
		if w.Code != 200 || !strings.Contains(w.Body.String(), step.want) || visits.Load() != step.opens {
			t.Fatalf("%s %s: status %d, opened %d sessions, want %d, expected %s", step.method, step.path, w.Code, visits.Load(), step.opens, step.want)
		}
	}
}
