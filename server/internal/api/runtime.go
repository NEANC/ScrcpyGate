package api

import (
	"database/sql"
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/framebus"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

// deploymentDiagnostics shows the effective transport policy without exposing proxy addresses.
func (s *Server) deploymentDiagnostics() [][]string {
	scheme, nets := "—", "—"
	if u, e := url.Parse(s.cfg.String("PUBLIC_BASE_URL", "")); e == nil && u.Scheme != "" {
		scheme = strings.ToUpper(u.Scheme)
	}
	proxy := s.cfg.Bool("TRUST_PROXY", false)
	if proxy {
		count := 0
		for _, entry := range strings.Split(s.cfg.String("TRUSTED_PROXY_IPS", "127.0.0.1,::1"), ",") {
			v := strings.TrimSpace(entry)
			_, ipErr := netip.ParseAddr(v)
			if _, err := netip.ParsePrefix(v); ipErr == nil || err == nil {
				count++
			}
		}
		nets = strconv.Itoa(count)
	}
	toggle := map[bool]string{true: "ON", false: "OFF"}
	return [][]string{{"PUBLIC_BASE_URL", scheme}, {"SESSION_COOKIE_SECURE", toggle[s.cookie == "__Host-wsid"]}, {"TRUST_PROXY", toggle[proxy]}, {"TRUSTED_PROXY_IPS", nets}}
}

// runtimePage binds an edit to its device and page while allowing other pages to change.
func runtimePage(area, id, raw string, values M, fields map[string]config.Field) (M, string) {
	selected := M{}
	for k, v := range values {
		if _, ok := fields[k]; ok {
			selected[k] = v
		}
	}
	if area == "" {
		return selected, storage.Digest(raw)
	}
	b, _ := json.Marshal([]any{area, id, selected})
	return selected, storage.Digest(string(b))
}

// runtimeEditor validates partial page replacements against the frozen public editor schema.
func (s *Server) runtimeEditor(w http.ResponseWriter, r *http.Request) {
	area, id := r.URL.Query().Get("area"), r.URL.Query().Get("device_id")
	video := area == "" || area == "quality"
	if !video && (id != "" || !slices.Contains([]string{"logs", "site", "security"}, area)) {
		fail(w, 422, "invalid area")
		return
	}
	var draft struct {
		Revision string `json:"revision"`
		Values   M      `json:"values"`
	}
	save := r.Method == "PUT"
	if save && !body(w, r, &draft) {
		return
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	tx, e := s.db.BeginTx(r.Context(), &sql.TxOptions{ReadOnly: !save})
	if e != nil {
		fail(w, 503, "settings unavailable")
		return
	}
	defer tx.Rollback()
	key := "runtime_options_v1"
	list := s.cfg.Fields(area, id != "")
	target := ""
	if id != "" {
		if e = tx.QueryRow("SELECT coalesce(nullif(address,''),id) FROM devices WHERE id=?", id).Scan(&target); e != nil {
			fail(w, 404, "device not found")
			return
		}
		key += ":" + id
		global := s.cfg.Bool("SG_RTC_ENABLED", true) && !s.cfg.Bool("SCRCPYGATE_WS_ONLY", false)
		source := "default"
		if s.cfg.String("SG_RTC_TARGET", "") != "" {
			source = "env"
		}
		list = append([]config.Field{{Name: "webrtc", Area: "quality", Kind: "bool", Group: "encoder", ZH: "WebRTC 视频（5.1 · raw）", EN: "WebRTC video (5.1 · raw)", Source: source, Global: &global, Default: rtc.Enabled(s.cfg, target)}}, list...)
		if framebus.Directory(s.cfg, target) != "" {
			list = append([]config.Field{{Name: "framebus_video", Area: "quality", Kind: "bool", Group: "encoder", ZH: "投屏来源", EN: "Video source", Source: "env", Default: framebus.VideoEnabled(s.cfg, target)}}, list...)
		}
	}
	fields := map[string]config.Field{}
	for _, field := range list {
		fields[field.Name] = field
	}
	var raw string
	if e = tx.QueryRow("SELECT value FROM settings WHERE key=?", key).Scan(&raw); e != nil && e != sql.ErrNoRows {
		fail(w, 503, "settings unavailable")
		return
	}
	values := M{}
	if raw != "" && (json.Unmarshal([]byte(raw), &values) != nil || values == nil) {
		fail(w, 422, "invalid stored settings")
		return
	}
	selected, revision := runtimePage(area, id, raw, values, fields)
	if save {
		if draft.Values == nil {
			fail(w, 422, "invalid settings")
			return
		}
		for name, v := range draft.Values {
			field, ok := fields[name]
			if !ok || !field.Accepts(v) {
				fail(w, 422, "invalid setting "+name)
				return
			}
		}
		if draft.Revision != revision {
			fail(w, 409, "settings changed")
			return
		}
		if draft.Values["webrtc"] == true && values["webrtc"] != true && (!rtc.Enabled(s.cfg.Encoder(`{"webrtc":true}`), target) || !rtc.Installed(s.cfg, s.root)) {
			fail(w, 422, "WebRTC unavailable for device")
			return
		}
		if area == "" {
			values = M{}
		} else {
			for k := range fields {
				delete(values, k)
			}
		}
		for k, v := range draft.Values {
			values[k] = v
		}
		if id == "" && video {
			effective := func(name string) float64 {
				if n, ok := values[name].(float64); ok {
					return n
				}
				return fields[name].Default.(float64)
			}
			if effective("VIDEO_QUEUE_SOFT_LIMIT") >= effective("VIDEO_QUEUE_MAXSIZE") {
				fail(w, 422, "invalid queue limits")
				return
			}
		}
		data, e := json.Marshal(values)
		if e != nil {
			fail(w, 422, "invalid values")
			return
		}
		raw = string(data)
		if _, e = tx.Exec("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", key, raw); e != nil {
			fail(w, 503, "settings unavailable")
			return
		}
		selected, revision = runtimePage(area, id, raw, values, fields)
	}
	out := M{"fields": list, "values": selected, "revision": revision, "diagnostics": []M{}}
	if id == "" && (area == "" || area == "site") {
		out["diagnostics"] = s.deploymentDiagnostics()
	}
	if area != "" {
		out["area"] = area
	}
	if video {
		devices, e := storage.Rows(tx, "SELECT id,name FROM devices ORDER BY name,id")
		if e != nil {
			fail(w, 503, "devices unavailable")
			return
		}
		out["devices"] = devices
	}
	if tx.Commit() != nil {
		fail(w, 503, "settings unavailable")
		return
	}
	if save {
		if id == "" {
			s.cfg.Apply([]byte(raw))
		}
		current(r).action = "runtime_settings_update"
		if video {
			current(r).action = "video_runtime_update"
		}
		out["ok"] = true
	}
	if video {
		out["ceiling"] = s.cfg.Float("max_mbps", 10)
	}
	if area == "quality" && id == "" {
		out["rtc_helpers_available"] = rtc.Installed(s.cfg, s.root)
		out["ws_only"] = s.cfg.Bool("SCRCPYGATE_WS_ONLY", false)
		out["rtc_udp_port"] = s.cfg.Int("SG_RTC_UDP_PORT", 5001)
	}
	reply(w, 200, out)
}
