package api

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestGeoPreferences verifies write-only credentials, environment priority and Python-compatible settings.
func TestGeoPreferences(t *testing.T) {
	for _, k := range []string{"GEO_ACCOUNT_ID", "GEO_LICENSE_KEY", "GEO_LICENSE_KEY_FILE"} {
		t.Setenv(k, "")
	}
	s, db := fixture(t)
	sid, k := adminSession(t, s)
	request := func(method, path, data string, code int) M {
		t.Helper()
		w := call(s, method, "/api/admin/geo/"+path, data, sid, k)
		var out M
		if w.Code != code || json.Unmarshal(w.Body.Bytes(), &out) != nil || strings.Contains(w.Body.String(), "private-value") {
			t.Fatal(path, w.Code)
		}
		return out
	}
	request("PUT", "credentials", `{"account_id":"45","license_key":"private-value"}`, 200)
	if b, e := os.ReadFile(filepath.Join(db.Dir, ".geo-credentials.json")); e != nil || !strings.Contains(string(b), "private-value") {
		t.Fatal("credential persistence", e)
	}
	request("PUT", "credentials", `{"account_id":"99"}`, 400)
	if request("GET", "status", "", 200)["license_key_present"] != true {
		t.Fatal("missing key")
	}
	request("PUT", "schedule", `{"interval_hours":0}`, 400)
	request("PUT", "schedule", `{"interval_hours":4}`, 200)
	if db.Setting("_geo_update_interval_hours", "") != "4" {
		t.Fatal("schedule")
	}
	request("PUT", "downloads", `{"source":"github","editions":["invalid"],"proxy_mode":"system"}`, 400)
	request("PUT", "downloads", `{"source":"maxmind","editions":["GeoLite2-City"],"proxy_mode":"custom","proxy_url":"http://localhost:8000/path"}`, 400)
	request("PUT", "downloads", `{"source":"maxmind","editions":["GeoLite2-Country"],"proxy_mode":"custom","proxy_url":"http://localhost:8000"}`, 200)
	st := request("GET", "status", "", 200)
	if st["credential_verification"] != "unverified" || st["next_due_ts"] != float64(0) || st["database"].(M)["size_bytes"] != float64(0) || st["progress"].(M)["downloaded_bytes"] != float64(0) {
		t.Fatal("missing initial update state")
	}
	if st["download_settings"].(M)["proxy_url"] != "http://localhost:8000" || st["interval_hours"] != float64(4) {
		t.Fatal("missing settings")
	}
	pair, _ := s.geoCredentials()
	d, _ := s.geoDownloadSettings()
	state := M{}
	pair.recordVerification(state, d, "")
	if err := s.saveGeoState(state); err != nil {
		t.Fatal(err)
	}
	if request("GET", "status", "", 200)["credential_verification"] != "verified" {
		t.Fatal("verified receipt")
	}
	request("PUT", "credentials", `{"account_id":"46","license_key":"updated-value"}`, 200)
	if request("GET", "status", "", 200)["credential_verification"] != "unverified" {
		t.Fatal("reused previous account status")
	}
	t.Setenv("GEO_ACCOUNT_ID", "1")
	if request("GET", "status", "", 200)["license_key_present"] != false {
		t.Fatal("mixed credentials")
	}
	request("PUT", "credentials", `{}`, 409)
	t.Setenv("GEO_ACCOUNT_ID", "")
	request("DELETE", "credentials", "", 200)
	if request("GET", "status", "", 200)["license_key_present"] != false {
		t.Fatal("clear")
	}
}
