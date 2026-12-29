package api

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestBandwidthRoundTrip preserves the effective mode, including an explicit empty preset.
func TestBandwidthRoundTrip(t *testing.T) {
	s, db := fixture(t)
	sid, csrf := adminSession(t, s)
	check := func(tier string) {
		t.Helper()
		q, err := s.loadQuality("")
		if err != nil || q.tier != tier || q.defaults.Auto != (tier == "auto") {
			t.Fatalf("tier %q auto %v, want %q: %v", q.tier, q.defaults.Auto, tier, err)
		}
	}
	check("auto")
	if err := db.Save(map[string]string{"video_bandwidth_preset": "", "video_bandwidth_profile": "h264:2mbps"}); err != nil {
		t.Fatal(err)
	}
	check("2mbps")
	w := call(s, "GET", "/api/admin/settings/export", "", sid, "")
	var result struct{ Video M }
	if json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Video["video_bandwidth_preset"] != "2mbps" {
		t.Fatal("export lost effective preset")
	}
	for _, tc := range []struct{ payload, want string }{
		{`{}`, "2mbps"}, {`{"video_bandwidth_preset":"auto"}`, "auto"}, {`{"video_bandwidth_preset":""}`, ""},
	} {
		w = call(s, "POST", "/api/admin/settings/import", `{"settings":{},"video":`+tc.payload+`}`, sid, csrf)
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body)
		}
		check(tc.want)
	}
}

// TestSiteSettings round-trips supported settings and rejects credential injection.
func TestSiteSettings(t *testing.T) {
	s, db := fixture(t)
	sid, k := adminSession(t, s)
	request := func(method, path string, v M, status int) M {
		t.Helper()
		raw, _ := json.Marshal(v)
		w := call(s, method, "/api/admin/"+path, string(raw), sid, k)
		var out M
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &out) != nil || strings.Contains(w.Body.String(), "private-value") {
			t.Fatal(path, w.Code, w.Body)
		}
		return out
	}
	if got := request("GET", "settings", nil, 200)["settings"].(M)["accessLogEnabled"]; got != false {
		t.Fatalf("access detail default = %v, want false", got)
	}
	request("PUT", "settings", M{"expiryReminderDays": 9, "themeMode": "dark", "systemName": "Preview", "geoMode": "enforce", "geoAllowedCountries": "CN"}, 200)
	if got := request("GET", "settings", nil, 200)["settings"].(M); got["geoMode"] != nil || got["themeMode"] != nil || got["systemName"] != nil || got["language"] != nil || got["expiryReminderDays"] != float64(9) {
		t.Fatal(got)
	}
	if err := db.Save(map[string]string{"alas_hidden_tasks": "Main Main2", "alas_hidden_webui_menus": "Update"}); err != nil {
		t.Fatal(err)
	}
	out := request("GET", "settings/export", nil, 200)
	if err := db.Save(map[string]string{"alas_hidden_tasks": "", "alas_hidden_webui_menus": ""}); err != nil {
		t.Fatal(err)
	}
	if out["settings"].(M)["geoAllowedCountries"] != nil {
		t.Fatal(out)
	}
	request("POST", "settings/reset", M{}, 200)
	out["alas"].(M)["token"] = "private-value"
	request("POST", "settings/import", out, 400)
	if db.Setting("expiry_reminder_days", "") == "9" {
		t.Fatal("partial import")
	}
	delete(out["alas"].(M), "token")
	request("POST", "settings/import", out, 200)
	if db.Setting("alas_hidden_tasks", "") != "Main Main2" || db.Setting("alas_hidden_webui_menus", "") != "Update" {
		t.Fatal("lost ALAS menus during import")
	}
	out["alas"].(M)["hidden_webui_menus"] = []string{"bad id"}
	request("POST", "settings/import", out, 400)
	if db.Setting("expiry_reminder_days", "") != "9" {
		t.Fatal("round trip")
	}
	request("POST", "settings/maintenance", M{"action": "clean-sessions"}, 200)
	if w := call(s, "POST", "/api/admin/settings/restart", "{}", sid, k); w.Code != 404 {
		t.Fatalf("unexpected service restart route: %d", w.Code)
	}
}
