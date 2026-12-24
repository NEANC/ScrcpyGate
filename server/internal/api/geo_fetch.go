package api

import (
	"context"
	"encoding/json"
	"io"
	"maps"
	"math/rand/v2"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
)

const geoRelease = "https://api.github.com/repos/P3TERX/GeoLite.mmdb/releases/latest"
const geoMirror = "https://github.com/P3TERX/GeoLite.mmdb/releases/download/"
const geoVendor = "https://download.maxmind.com"
const geoStorage = "mm-prod-geoip-databases.a2649acb697e2c09b632799562c076f2.r2.cloudflarestorage.com"

var releaseTag = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
var releaseHash = regexp.MustCompile(`^sha256:[0-9a-fA-F]{64}$`)

// geoClient permits only the two vendors' storage redirects. Only the first MaxMind request gets auth.
func geoClient(d geoDownloads) *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.DisableCompression = true
	if d.Mode == "custom" {
		u, _ := url.Parse(d.Proxy)
		tr.Proxy = http.ProxyURL(u)
	} else if d.Mode == "direct" {
		tr.Proxy = nil
	}
	return &http.Client{Transport: tr, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		r.Header.Del("Authorization")
		destination := "release-assets.githubusercontent.com"
		if d.Source == "maxmind" {
			destination = geoStorage
		}
		if len(via) > 3 || r.URL.Scheme != "https" || r.URL.Host != destination || r.URL.User != nil || r.URL.Fragment != "" || via[0].URL.String() == geoRelease {
			return http.ErrUseLastResponse
		}
		return nil
	}}
}

// geoGET never reports upstream bodies, signed URLs, credentials or socket errors to callers.
func geoGET(ctx context.Context, c *http.Client, addr string, pair geoPair) (io.ReadCloser, string) {
	req, e := http.NewRequestWithContext(ctx, "GET", addr, nil)
	if e != nil {
		return nil, "download_destination_rejected"
	}
	req.Header.Set("User-Agent", "ScrcpyGate-GeoUpdater/1.0")
	if req.URL.Host == "download.maxmind.com" {
		req.SetBasicAuth(pair.Account, pair.License)
	}
	res, e := c.Do(req)
	if e != nil {
		if ctx.Err() != nil {
			return nil, "timeout"
		}
		return nil, "network_error"
	}
	if res.StatusCode == 200 {
		return res.Body, ""
	}
	res.Body.Close()
	if res.StatusCode == 429 {
		return nil, "upstream_rate_limited"
	}
	if req.URL.Host == "download.maxmind.com" {
		if res.StatusCode == 401 {
			return nil, "license_rejected"
		}
		if res.StatusCode == 403 {
			return nil, "license_forbidden"
		}
	}
	return nil, "http_error"
}

// geoAsset pins a single stable release by filename, exact URL, byte length and published checksum.
func geoAsset(ctx context.Context, c *http.Client, edition string) (string, int64, string, string) {
	stream, code := geoGET(ctx, c, geoRelease, geoPair{})
	if code != "" {
		return "", 0, "", code
	}
	defer stream.Close()
	var r struct {
		Tag               string `json:"tag_name"`
		Draft, Prerelease bool
		Assets            []struct {
			ID, Size     int64
			Name, Digest string
			URL          string `json:"browser_download_url"`
		}
	}
	raw, e := io.ReadAll(io.LimitReader(stream, 1<<20+1))
	const invalid = "release_metadata_invalid"
	if e != nil || len(raw) > 1<<20 || json.Unmarshal(raw, &r) != nil || r.Draft || r.Prerelease || !releaseTag.MatchString(r.Tag) || r.Tag == "." || r.Tag == ".." {
		return "", 0, "", invalid
	}
	var uri, digest string
	var size int64
	for _, asset := range r.Assets {
		if asset.Name != edition+".mmdb" {
			continue
		}
		if uri != "" || asset.ID <= 0 || asset.Size <= 0 || asset.Size > maxGeoUpload || !releaseHash.MatchString(asset.Digest) || asset.URL != geoMirror+r.Tag+"/"+asset.Name {
			return "", 0, "", invalid
		}
		uri, digest, size = asset.URL, asset.Digest[7:], asset.Size
	}
	if uri == "" {
		return "", 0, "", invalid
	}
	return uri, size, digest, ""
}

// fetchGeo applies identical installation checks to downloaded databases and offline uploads.
func (s *Server) fetchGeo(ctx context.Context, c *http.Client, pair geoPair, source, edition string, state M) string {
	var code, digest string
	var size int64
	addr := geoVendor + "/geoip/databases/" + edition + "/download?suffix=tar.gz"
	if source == "github" {
		addr, size, digest, code = geoAsset(ctx, c, edition)
		if code != "" {
			return code
		}
	}
	stream, code := geoGET(ctx, c, addr, pair)
	if code != "" {
		return code
	}
	defer stream.Close()
	_, code = s.installGeo(stream, edition, source, source == "maxmind", size, digest, state)
	return code
}

// geoNumber reads counters from old JSON as well as the active job.
func geoNumber(state M, key string) int64 {
	switch n := state[key].(type) {
	case float64:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	}
	return 0
}

// geoReadiness applies the same quota to the browser button, manual requests and scheduled runs.
func (s *Server) geoReadiness(state, creds M, d geoDownloads, code string) M {
	now := time.Now().UTC()
	today := now.Format("2006-01-02")
	attempts, downloads := int64(0), int64(0)
	if state["day"] == today {
		attempts, downloads = geoNumber(state, "attempts"), geoNumber(state, "downloads")
	}
	enabled := s.cfg.Bool("GEO_UPDATE_ENABLED", true)
	wait := int64(600)
	last, _ := state["last_error"].(string)
	if last != "" || state["retry_configuration_changed"] == true {
		wait = 30
	}
	after := max(0, geoNumber(state, "last_attempt_ts")+wait-now.Unix())
	switch {
	case code != "":
	case len(d.Editions) == 0:
		code = "downloads_disabled"
	case !enabled:
		code = "updater_disabled"
	case d.Source == "maxmind" && creds["credentials_error"] != "":
		code = "credentials_unreadable"
	case d.Source == "maxmind" && creds["license_key_present"] != true:
		code = "license_key_missing"
	case d.Source == "maxmind" && creds["account_id_present"] != true:
		code = "account_id_missing"
	case after > 0:
		code = "too_soon"
	case attempts >= 30 || downloads+int64(len(d.Editions)) > 30:
		code = "daily_limit"
	}
	job, _ := state["job_state"].(string)
	if job == "" {
		job = "idle"
	}
	if job == "running" {
		job = "interrupted"
	}
	if s.geoRunning.Load() {
		code = "update_in_progress"
		job = "running"
	}
	stage, pct := "idle", 0
	switch job {
	case "running":
		stage, pct = "download", 30
	case "failed", "interrupted":
		stage = "failed"
	case "completed", "unchanged":
		stage, pct = "done", 100
	}
	status := M{"enabled": enabled, "can_update_now": code == "", "blocked_reason": code, "running": job == "running", "job_state": job, "attempts_today": attempts, "downloads_today": downloads, "retry_after_seconds": after, "min_manual_interval_seconds": 600, "retry_interval_seconds": 30, "max_downloads_per_day": 30, "last_error": last, "edition": "GeoLite2-City", "progress": M{"stage": stage, "percent": pct}, "events": []M{}, "download_base": geoVendor}
	for _, name := range strings.Fields("last_attempt_ts last_success_ts last_download_ts last_error_ts database_epoch database_size_bytes") {
		status[name] = geoNumber(state, name)
	}
	if enabled && len(d.Editions) > 0 {
		status["next_due_ts"] = geoNumber(state, "last_success_ts") + int64(s.geoHours())*3600
	}
	return status
}

// beginGeo persists the reservation before returning 202. The worker takes ownership of the lock.
func (s *Server) beginGeo(actor, trigger string) (M, string) {
	if !s.geoMu.TryLock() {
		return nil, "update_in_progress"
	}
	pair, credentials := s.geoCredentials()
	d, code := s.geoDownloadSettings()
	state := s.geoStateRead()
	status := s.geoReadiness(state, credentials, d, code)
	if status["can_update_now"] != true {
		s.geoMu.Unlock()
		return status, status["blocked_reason"].(string)
	}
	if !s.live.begin() {
		s.geoMu.Unlock()
		return nil, "updater_disabled"
	}
	now := time.Now().UTC()
	maps.Copy(state, M{"last_attempt_ts": now.Unix(), "day": now.Format("2006-01-02"), "trigger": trigger, "attempts": geoNumber(status, "attempts_today") + 1, "downloads": geoNumber(status, "downloads_today"), "last_error": "", "job_state": "running", "retry_configuration_changed": false})
	if s.saveGeoState(state) != nil {
		s.live.pending.Done()
		s.geoMu.Unlock()
		return nil, "state_persist_failed"
	}
	s.geoRunning.Store(true)
	status = s.geoReadiness(state, credentials, d, "")
	go s.runGeo(actor, d, pair, state)
	return status, ""
}

// runGeo completes a bounded update before shutdown drains the audit writer.
func (s *Server) runGeo(actor string, d geoDownloads, pair geoPair, state M) {
	defer s.live.pending.Done()
	defer s.geoMu.Unlock()
	defer s.geoRunning.Store(false)
	ctx, cancel := context.WithTimeout(s.geoCtx, 10*time.Minute)
	defer cancel()
	c := geoClient(d)
	defer c.CloseIdleConnections()
	code := ""
	for _, edition := range d.Editions {
		state["downloads"] = geoNumber(state, "downloads") + 1
		if s.saveGeoState(state) != nil {
			code = "state_persist_failed"
			break
		}
		if code = s.fetchGeo(ctx, c, pair, d.Source, edition, state); code != "" {
			break
		}
		state["last_download_ts"] = time.Now().Unix()
	}
	result := 200
	if code == "" {
		state["job_state"], state["last_success_ts"], state["last_error_ts"] = "completed", time.Now().Unix(), 0
	} else {
		result = 502
		state["job_state"], state["last_error"], state["last_error_ts"] = "failed", code, time.Now().Unix()
	}
	if s.saveGeoState(state) != nil {
		result, code = 503, "state_persist_failed"
	}
	s.events.Write(audit.Event{Action: "geo_database_update", User: actor, Status: result, Reason: code})
}

// geoCheck queues a manual update and returns stable errors compatible with the admin console.
func (s *Server) geoCheck(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	u.action = "geo_database_update_requested"
	status, code := s.beginGeo(u.Name, "manual")
	if code != "" {
		u.reason = code
		n := 409
		if code == "daily_limit" || code == "too_soon" {
			n = 429
		}
		if code == "too_soon" {
			w.Header().Set("Retry-After", strconv.FormatInt(geoNumber(status, "retry_after_seconds"), 10))
		}
		if code == "state_persist_failed" {
			n = 503
		}
		geoFail(w, n, code)
		return
	}
	reply(w, 202, M{"ok": true, "status": status})
}

// MonitorGeo avoids a startup download burst and rechecks a changed schedule once per minute.
func (s *Server) MonitorGeo(ctx context.Context) {
	jitter := min(86400, max(0, s.cfg.Int("GEO_UPDATE_JITTER_SECONDS", 1800)))
	timer := time.NewTimer(time.Duration(120+rand.IntN(jitter+1)) * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-timer.C:
			state := s.geoStateRead()
			last := max(geoNumber(state, "last_attempt_ts"), geoNumber(state, "last_success_ts"))
			if now.Unix() >= last+int64(s.geoHours())*3600 {
				s.beginGeo("system", "scheduled")
			}
			timer.Reset(time.Minute)
		}
	}
}
