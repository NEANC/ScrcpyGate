package api

import (
	maxmind "github.com/oschwald/maxminddb-golang/v2"
	"maps"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const maxGeoSize = 512 << 20

// geoDirectory supports both the default private directory and operator-managed read-only mounts.
func (s *Server) geoDirectory() string {
	return s.cfg.String("GEO_DATABASE_DIR", filepath.Join(s.db.Dir, "geoip"))
}

// openGeo validates the selected MMDB type and build timestamp before using it for access decisions.
func (s *Server) openGeo() (*maxmind.Reader, M) {
	dir := s.geoDirectory()
	meta := M{"file": "", "size_bytes": 0, "type": "", "modified_ts": 0, "built_ts": 0, "directory": dir, "available": false, "error": "database_missing", "max_age_days": 30, "epoch": int64(0), "city_available": false}
	entries, _ := os.ReadDir(dir)
	var latest os.FileInfo
	for _, item := range entries {
		if !strings.EqualFold(filepath.Ext(item.Name()), ".mmdb") {
			continue
		}
		info, e := item.Info()
		if e == nil && info.Mode().IsRegular() && info.Size() <= maxGeoSize && (latest == nil || !info.ModTime().Before(latest.ModTime())) {
			latest = info
		}
	}
	if latest == nil {
		return nil, meta
	}
	meta["file"], meta["modified_ts"], meta["size_bytes"] = latest.Name(), latest.ModTime().Unix(), latest.Size()
	db, e := maxmind.Open(filepath.Join(dir, latest.Name()))
	if e != nil {
		meta["error"] = "database_invalid"
		return nil, meta
	}
	kind, epoch := db.Metadata.DatabaseType, int64(db.Metadata.BuildEpoch)
	meta["type"], meta["epoch"], meta["built_ts"] = kind, epoch, epoch
	if !slices.Contains([]string{"GeoLite2-Country", "GeoIP2-Country", "GeoLite2-City", "GeoIP2-City"}, kind) {
		db.Close()
		meta["error"] = "invalid_database_type"
		return nil, meta
	}
	now := time.Now().Unix()
	if epoch < now-30*86400 || epoch > now+86400 {
		db.Close()
		meta["error"] = "database_expired"
		return nil, meta
	}
	meta["available"], meta["error"], meta["city_available"] = true, "", strings.HasSuffix(kind, "-City")
	return db, meta
}

// geoPolicy combines saved settings with an optional draft that never touches the live database.
func (s *Server) geoPolicy(changes map[string]string) map[string]string {
	policy := map[string]string{"geo_mode": "off", "geo_allowed_countries": "CN", "geo_unknown_action": "deny", "geo_allow_cidrs": ""}
	for name, def := range policy {
		policy[name] = s.cfg.String(strings.ToUpper(name), def)
	}
	rows, err := s.db.Query("SELECT key,value FROM settings WHERE key IN ('geo_mode','geo_allowed_countries','geo_unknown_action','geo_allow_cidrs')")
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var name, value string
			if rows.Scan(&name, &value) == nil {
				policy[name] = value
			}
		}
	}
	for k, v := range changes {
		if _, ok := policy[k]; ok {
			policy[k] = v
		}
	}
	return policy
}

// geoLookup never performs network lookups or sends a client IP to a third party.
func geoLookup(db *maxmind.Reader, ip netip.Addr) (string, string, string) {
	if !ip.IsValid() {
		return "invalid", "", "invalid"
	}
	kind := "public"
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() {
		kind = "private"
	}
	for _, cidr := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "2001:db8::/32"} {
		if netip.MustParsePrefix(cidr).Contains(ip) {
			kind = "private"
		}
	}
	if db == nil {
		return kind, "", "unavailable"
	}
	if kind != "public" {
		return kind, "", kind
	}
	v := db.Lookup(ip)
	if v.Err() != nil {
		return kind, "", "unavailable"
	}
	var record struct {
		Country struct {
			ISO string `maxminddb:"iso_code"`
		} `maxminddb:"country"`
	}
	if v.Found() && v.Decode(&record) != nil {
		return kind, "", "unavailable"
	}
	if record.Country.ISO == "" {
		return kind, "", "unknown"
	}
	return kind, record.Country.ISO, "public"
}

// geoSimulation is the single decision path for enforcement and the administrator's self-lockout preview.
func (s *Server) geoSimulation(ip netip.Addr, policy map[string]string) M {
	db, meta := s.openGeo()
	if db != nil {
		defer db.Close()
	}
	kind, country, lookup := geoLookup(db, ip)
	countries := strings.Fields(strings.ReplaceAll(strings.ToUpper(policy["geo_allowed_countries"]), ",", " "))
	slices.Sort(countries)
	mode := policy["geo_mode"]
	forced := s.cfg.Bool("GEO_ENFORCE_DISABLED", false)
	status, reason, decision, would := 200, "", "allow", "allow"
	switch {
	case forced || mode == "off":
		reason = "policy_off"
	case containsIP(policy["geo_allow_cidrs"], ip):
	case mode == "observe":
		decision = "observe_geo"
	case lookup == "unavailable":
		status, reason, decision, would = 503, "geo_database_unavailable", "db_unavailable", "deny"
	case country != "" && !slices.Contains(countries, country) || country == "" && policy["geo_unknown_action"] != "allow":
		status, reason, decision, would = 403, "geo_access_denied", "deny_geo", "deny"
	}
	return M{"ip": ip.String(), "ip_class": kind, "country": country, "would": would, "reason": reason, "decision": decision, "status_code": status, "mode": mode, "forced_off": forced,
		"unknown_action": policy["geo_unknown_action"], "allowed_countries": countries, "database_available": db != nil && lookup != "unavailable", "database_epoch": meta["epoch"], "database_error": meta["error"]}
}

// geoDecision skips the MMDB when the policy is disabled.
func (s *Server) geoDecision(ip netip.Addr) (int, string, string) {
	policy := s.geoPolicy(nil)
	if s.cfg.Bool("GEO_ENFORCE_DISABLED", false) || policy["geo_mode"] == "off" {
		return 0, "", "allow"
	}
	result := s.geoSimulation(ip, policy)
	status := result["status_code"].(int)
	if status == 200 {
		status = 0
	}
	return status, result["country"].(string), result["decision"].(string)
}

// geoSafe rejects an unavailable enforcing database even with explicit self-denial confirmation.
func (s *Server) geoSafe(w http.ResponseWriter, ip string, changes map[string]string, confirm bool) bool {
	if s.cfg.Bool("GEO_ENFORCE_DISABLED", false) {
		return true
	}
	for key := range changes {
		if !strings.HasPrefix(key, "geo_") {
			continue
		}
		policy := s.geoPolicy(changes)
		if policy["geo_mode"] != "enforce" {
			return true
		}
		addr, _ := netip.ParseAddr(ip)
		v := s.geoSimulation(addr, policy)
		if v["database_available"] != true || v["status_code"] == 503 {
			w.Header().Set("X-Geo-Error", "database_unavailable")
			fail(w, 409, "geo_database_unavailable")
			return false
		}
		if v["would"] == "deny" && !confirm {
			w.Header().Set("X-Geo-Self-Lockout", "1")
			w.Header().Set("X-Geo-Self-Result", "deny")
			fail(w, 409, "geo_self_lockout")
			return false
		}
		break
	}
	return true
}

// geoRequest serves metadata and policy simulations without exposing updater credentials.
func (s *Server) geoRequest(w http.ResponseWriter, r *http.Request) {
	pair, status := s.geoCredentials()
	present := status["license_key_present"]
	if strings.HasSuffix(r.URL.Path, "/status") {
		db, meta := s.openGeo()
		if db != nil {
			db.Close()
		}
		policy := s.geoPolicy(nil)
		pub := M{"mode": policy["geo_mode"], "unknown_action": policy["geo_unknown_action"], "forced_off": s.cfg.Bool("GEO_ENFORCE_DISABLED", false), "allowed_countries": strings.Fields(strings.ReplaceAll(policy["geo_allowed_countries"], ",", " ")), "allow_cidrs": strings.Fields(strings.ReplaceAll(policy["geo_allow_cidrs"], ",", " "))}
		d, code := s.geoDownloadSettings()
		state := s.geoStateRead()
		maps.Copy(status, s.geoReadiness(state, status, d, code))
		pair.verification(status, state, d)
		maps.Copy(status, M{"interval_hours": s.geoHours(), "download_settings": d.summary(code, true), "database": meta, "policy": pub, "simulation_supported": true, "license_key_present": present, "max_allowed_countries": 250, "max_allow_cidrs": 64, "databases": s.geoInventory(meta, state), "upload_max_bytes": maxGeoUpload, "upload_archive_max_bytes": maxGeoArchive})
		reply(w, 200, status)
		return
	}
	data := M{}
	if r.Method == "POST" {
		if !body(w, r, &data) {
			return
		}
	} else {
		for key, v := range r.URL.Query() {
			data[key] = v[0]
		}
	}
	raw, _ := data["ip"].(string)
	if slices.Contains([]string{"", "auto", "me", "self"}, raw) {
		raw = current(r).ip
	}
	addr, e := netip.ParseAddr(raw)
	if e != nil || addr.Zone() != "" {
		fail(w, 400, "invalid address")
		return
	}
	addr = addr.Unmap()
	draft := maps.Clone(data)
	if draft == nil {
		draft = M{}
	}
	for k, to := range map[string]string{"mode": "geoMode", "countries": "geoAllowedCountries", "unknown_action": "geoUnknownAction", "unknownAction": "geoUnknownAction", "allow_cidrs": "geoAllowCidrs", "allowCidrs": "geoAllowCidrs"} {
		if v, ok := data[k]; ok {
			draft[to] = v
		}
	}
	updates, ok := siteUpdates(draft)
	if !ok {
		fail(w, 400, "invalid policy")
		return
	}
	sim := s.geoSimulation(addr, s.geoPolicy(updates))
	sim["self"] = addr.String() == current(r).ip
	if r.Method == "POST" {
		reply(w, 200, M{"ok": true, "simulation": sim, "license_key_present": present})
		return
	}
	reply(w, 200, sim)
}
