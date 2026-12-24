package api

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestSiteSettings round-trips the public export while rejecting credential injection and self lockout.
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
	request("PUT", "settings", M{"geoAllowCidrs": "0.0.0.0/0"}, 400)
	request("PUT", "settings", M{"geoMode": "enforce"}, 409)
	request("PUT", "settings", M{"themeMode": "dark", "systemName": "Preview", "geoMode": "observe", "geoAllowedCountries": "us,cn,US", "geoAllowCidrs": "10.0.1.1/8"}, 200)
	if v := request("GET", "geo/simulate?ip=auto", nil, 200); v["self"] != true || v["mode"] != "observe" || v["would"] != "allow" {
		t.Fatal(v)
	}
	if v := request("POST", "geo/preview", M{"geoMode": "enforce"}, 200)["simulation"].(M); v["database_available"] != false {
		t.Fatal(v)
	}
	request("GET", "geo/status", nil, 200)
	out := request("GET", "settings/export", nil, 200)
	if out["settings"].(M)["geoAllowedCountries"] != "US,CN" {
		t.Fatal(out)
	}
	request("POST", "settings/reset", M{}, 200)
	out["alas"].(M)["token"] = "private-value"
	request("POST", "settings/import", out, 400)
	if db.Setting("ui_system_name", "") == "Preview" {
		t.Fatal("partial import")
	}
	delete(out["alas"].(M), "token")
	request("POST", "settings/import", out, 200)
	if db.Setting("ui_system_name", "") != "Preview" {
		t.Fatal("round trip")
	}
	request("POST", "settings/maintenance", M{"action": "clean-sessions"}, 200)
	request("POST", "settings/restart", M{}, 400)
}
