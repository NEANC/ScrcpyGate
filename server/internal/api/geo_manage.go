package api

import (
	"encoding/json/v2"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
)

const (
	geoSecrets     = ".geo-credentials.json"
	geoPreferences = ".geo-downloads.json"
	geoInterval    = "_geo_update_interval_hours"
)

var editions = []string{"GeoLite2-Country", "GeoLite2-City"}
var geoAccount = regexp.MustCompile(`^[0-9]{1,20}$`)
var geoLicense = regexp.MustCompile(`^[A-Za-z0-9_-]{1,256}$`)

type geoPair struct {
	Account string `json:"account_id"`
	License string `json:"license_key"`
}
type geoDownloads struct {
	Source   string   `json:"source"`
	Editions []string `json:"editions"`
	Mode     string   `json:"proxy_mode"`
	Proxy    string   `json:"proxy_url"`
}

// geoRead admits only small private regular files, using the same names as the original server.
func (s *Server) geoRead(name string, target any) error {
	path := filepath.Join(s.db.Dir, name)
	info, e := os.Lstat(path)
	if e != nil {
		return e
	}
	if !info.Mode().IsRegular() || info.Size() > 8192 || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return os.ErrPermission
	}
	f, e := os.Open(path)
	if e != nil {
		return e
	}
	defer f.Close()
	if opened, e := f.Stat(); e != nil || !os.SameFile(info, opened) {
		return os.ErrPermission
	}
	raw, e := io.ReadAll(io.LimitReader(f, 8193))
	if e != nil || len(raw) > 8192 {
		return os.ErrInvalid
	}
	return json.Unmarshal(raw, target, json.RejectUnknownMembers(true))
}

// geoWrite commits a complete 0600 file on the same volume without truncating the previous pair.
func (s *Server) geoWrite(name string, data any) error {
	path := filepath.Join(s.db.Dir, name)
	if st, e := os.Lstat(path); e == nil && !st.Mode().IsRegular() {
		return os.ErrPermission
	}
	raw, e := json.Marshal(data)
	if e != nil {
		return e
	}
	f, e := os.CreateTemp(s.db.Dir, ".geo-*.tmp")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	if _, e = f.Write(raw); e == nil {
		e = f.Sync()
	}
	closeErr := f.Close()
	if e != nil {
		return e
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}

// geoCredentials never combines a server environment account with a saved license.
func (s *Server) geoCredentials() (geoPair, M) {
	account := strings.TrimSpace(os.Getenv("GEO_ACCOUNT_ID"))
	managed := account != "" || strings.TrimSpace(os.Getenv("GEO_LICENSE_KEY")) != "" || strings.TrimSpace(os.Getenv("GEO_LICENSE_KEY_FILE")) != ""
	_, e := os.Lstat(filepath.Join(s.db.Dir, geoSecrets))
	saved := e == nil
	var pair geoPair
	src, code := "none", ""
	if managed {
		src = "environment"
		pair.Account = account
		pair.License, e = config.Secret("GEO_LICENSE_KEY")
	} else if !os.IsNotExist(e) {
		src = "file"
		e = s.geoRead(geoSecrets, &pair)
	} else {
		e = nil
	}
	if e != nil || pair.Account != "" && !geoAccount.MatchString(pair.Account) || pair.License != "" && !geoLicense.MatchString(pair.License) {
		pair = geoPair{}
		code = "credentials_unreadable"
	}
	return pair, M{"credentials_saved": saved, "credential_source": src, "credentials_managed": managed, "credentials_error": code, "account_id_present": pair.Account != "", "license_key_present": pair.License != ""}
}

// validate accepts a fixed edition list and a proxy authority without a path or query.
func (d geoDownloads) validate() string {
	if d.Source != "github" && d.Source != "maxmind" {
		return "download_source_invalid"
	}
	if d.Editions == nil || len(d.Editions) > len(editions) {
		return "download_editions_invalid"
	}
	for i, edition := range d.Editions {
		if !slices.Contains(editions, edition) || slices.Contains(d.Editions[:i], edition) {
			return "download_editions_invalid"
		}
	}
	if d.Mode != "direct" && d.Mode != "system" && d.Mode != "custom" {
		return "proxy_mode_invalid"
	}
	if d.Proxy == "" {
		if d.Mode == "custom" {
			return "proxy_required"
		}
		return ""
	}
	u, e := url.Parse(d.Proxy)
	if e != nil || len(d.Proxy) > 2048 || u.Scheme != "http" && u.Scheme != "https" || u.Hostname() == "" || strings.ContainsAny(d.Proxy, "\\ \r\n\t?#") || strings.ContainsAny(u.Hostname(), "%@") || u.User != nil && u.User.Username() == "" || u.EscapedPath() != "" && u.EscapedPath() != "/" {
		return "proxy_invalid"
	}
	port, e := strconv.Atoi(u.Port())
	if e != nil || port < 1 || port > 65535 {
		return "proxy_invalid"
	}
	return ""
}

// geoDownloadSettings treats a broken private file as disabled instead of switching sources.
func (s *Server) geoDownloadSettings() (geoDownloads, string) {
	d := geoDownloads{Source: "github"}
	e := s.geoRead(geoPreferences, &d)
	if os.IsNotExist(e) {
		return geoDownloads{"github", []string{editions[1]}, "system", ""}, ""
	}
	if e != nil || d.validate() != "" {
		return geoDownloads{"github", []string{}, "system", ""}, "download_settings_unreadable"
	}
	return d, ""
}

// summary restricts readback of the saved proxy to the existing admin status endpoint.
func (d geoDownloads) summary(code string, admin bool) M {
	v := M{"source": d.Source, "editions": d.Editions, "proxy_mode": d.Mode, "proxy_configured": d.Proxy != "", "error": code}
	if admin {
		v["proxy_url"] = d.Proxy
	}
	return v
}

// geoHours honors the stored schedule before the deployment default.
func (s *Server) geoHours() int {
	n, _ := strconv.Atoi(s.db.Setting(geoInterval, ""))
	if n >= 1 && n <= 168 {
		return n
	}
	return min(168, max(1, s.cfg.Int("GEO_UPDATE_INTERVAL_HOURS", 12)))
}

// geoFail reports only stable error codes, never URLs or untrusted data.
func geoFail(w http.ResponseWriter, status int, code string) {
	w.Header().Set("X-Geo-Update-Error", code)
	fail(w, status, "geo_update_failed")
}

// geoManage serializes edits with downloads to avoid changing credentials mid-transfer.
func (s *Server) geoManage(w http.ResponseWriter, r *http.Request) {
	if !s.geoMu.TryLock() {
		geoFail(w, 409, "update_in_progress")
		return
	}
	defer s.geoMu.Unlock()
	op := strings.TrimPrefix(r.URL.Path, "/api/admin/geo/")
	current(r).action = "geo_" + op + "_update"
	var input M
	if r.Method == "PUT" {
		if !body(w, r, &input) {
			return
		}
		if input == nil {
			geoFail(w, 400, "invalid_request")
			return
		}
	}
	switch op {
	case "schedule":
		hours, ok := input["interval_hours"].(float64)
		if len(input) != 1 || !ok || hours != float64(int(hours)) || hours < 1 || hours > 168 {
			geoFail(w, 400, "interval_invalid")
			return
		}
		if s.db.Save(map[string]string{geoInterval: strconv.Itoa(int(hours))}) != nil {
			geoFail(w, 503, "state_persist_failed")
			return
		}
		reply(w, 200, M{"interval_hours": hours})
	case "credentials":
		pair, status := s.geoCredentials()
		if status["credentials_managed"] == true {
			geoFail(w, 409, "credentials_managed")
			return
		}
		if r.Method == "DELETE" {
			current(r).action = "geo_credentials_clear"
			if e := os.Remove(filepath.Join(s.db.Dir, geoSecrets)); e != nil && !os.IsNotExist(e) {
				geoFail(w, 503, "credentials_write_failed")
				return
			}
		} else {
			for k, v := range input {
				if _, ok := v.(string); !ok || k != "account_id" && k != "license_key" {
					geoFail(w, 400, "credentials_invalid")
					return
				}
			}
			account, _ := input["account_id"].(string)
			key, _ := input["license_key"].(string)
			account, key = strings.TrimSpace(account), strings.TrimSpace(key)
			if account != "" && key == "" && account != pair.Account {
				geoFail(w, 400, "license_key_required")
				return
			}
			if account != "" {
				pair.Account = account
			}
			if key != "" {
				pair.License = key
			}
			if !geoAccount.MatchString(pair.Account) {
				geoFail(w, 400, "account_id_invalid")
				return
			}
			if !geoLicense.MatchString(pair.License) {
				geoFail(w, 400, "license_key_invalid")
				return
			}
			if s.geoWrite(geoSecrets, pair) != nil {
				geoFail(w, 503, "credentials_write_failed")
				return
			}
		}
		_, status = s.geoCredentials()
		reply(w, 200, status)
	case "downloads":
		previous, _ := s.geoDownloadSettings()
		var d geoDownloads
		clear, ok := input["clear_proxy"].(bool)
		if _, exists := input["clear_proxy"]; exists && !ok {
			geoFail(w, 400, "download_settings_invalid")
			return
		}
		delete(input, "clear_proxy")
		raw, _ := json.Marshal(input)
		if json.Unmarshal(raw, &d, json.RejectUnknownMembers(true)) != nil || clear && d.Proxy != "" {
			geoFail(w, 400, "download_settings_invalid")
			return
		}
		if _, exists := input["source"]; !exists {
			d.Source = previous.Source
		}
		d.Proxy = strings.TrimSpace(d.Proxy)
		if !clear && d.Proxy == "" {
			d.Proxy = previous.Proxy
		}
		if code := d.validate(); code != "" {
			geoFail(w, 400, code)
			return
		}
		if s.geoWrite(geoPreferences, d) != nil {
			geoFail(w, 503, "download_settings_write_failed")
			return
		}
		reply(w, 200, d.summary("", false))
	}
}
