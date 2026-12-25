package api

import (
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"maps"
	"math"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
)

//go:embed catalog.json
var catalogJSON []byte
var catalog struct {
	Video     M        `json:"video"`
	Workbench M        `json:"workbench"`
	Dock      []string `json:"dock"`
	Anchors   []string `json:"anchors"`
}

// init loads the public labels and defaults captured from the existing UI.
func init() {
	if e := json.Unmarshal(catalogJSON, &catalog); e != nil {
		panic(e)
	}
}

type profile struct {
	Bitrate    int    `json:"video_bit_rate"`
	Size       int    `json:"max_size"`
	FPS        int    `json:"max_fps"`
	Label      string `json:"label,omitempty"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
	Fullscreen bool   `json:"fullscreen_only,omitempty"`
}
type qualitySettings struct {
	settings                                       map[string]string
	profiles                                       map[string]profile
	labels                                         map[string]string
	order, enabled, modes                          []string
	configured, def, full, tier, requested, reason string
	limit                                          int
	current, defaults                              mirror.Options
}

var builtin = []string{"smooth", "balanced", "sharp", "low_latency"}
var invalidVideo = errors.New("invalid video settings")

// valid checks the configured preset limits, independently of the smaller emergency preset.
func (p profile) valid() bool {
	return p.Bitrate >= 100000 && p.Bitrate <= 10000000 && p.Size >= 854 && p.Size <= 1920 && p.FPS >= 15 && p.FPS <= 240 && (p.Width == 0 || p.Width >= 320 && p.Width <= 3840) && (p.Height == 0 || p.Height >= 240 && p.Height <= 2160)
}

// choices preserves catalog order while intersecting a comma-separated allowlist.
func choices(raw string, available []string) []string {
	parts := strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == ';' || r == ' ' })
	selected := []string{}
	for _, v := range available {
		if len(parts) == 0 || slices.Contains(parts, v) {
			selected = append(selected, v)
		}
	}
	return selected
}

// loadQuality reads only video and viewer keys, never other server credentials.
func (s *Server) loadQuality(user string) (qualitySettings, error) {
	q := qualitySettings{settings: map[string]string{}, profiles: map[string]profile{}, labels: map[string]string{}, order: slices.Clone(builtin)}
	rows, e := s.db.Query(`SELECT key,value FROM settings WHERE key GLOB 'video_*' OR key GLOB 'viewer_*' OR key IN ('max_size','max_fps','auto_stop_minutes','max_session_minutes','control_idle_minutes','disconnect_seconds','unwatched_seconds','scrcpy_stream_mode','scrcpy_enabled_stream_modes')`)
	if e != nil {
		return q, e
	}
	for rows.Next() {
		var k, v string
		if e = rows.Scan(&k, &v); e != nil {
			rows.Close()
			return q, e
		}
		q.settings[k] = v
	}
	rows.Close()
	if rows.Err() != nil {
		return q, rows.Err()
	}
	raw := q.settings
	q.limit, _ = strconv.Atoi(raw["video_max_size_limit"])
	if q.limit < 640 || q.limit > 1920 {
		q.limit = 1920
	}
	q.modes = choices(raw["scrcpy_enabled_stream_modes"], []string{"raw", "protocol", "legacy"})
	if len(q.modes) == 0 || raw["scrcpy_enabled_stream_modes"] == "" {
		q.modes = []string{"raw"}
	}
	for _, id := range builtin {
		p := profile{}
		base := catalog.Video["profiles"].(M)[id].(M)
		for key, dest := range map[string]*int{"max_size": &p.Size, "max_fps": &p.FPS, "video_bit_rate": &p.Bitrate} {
			*dest, _ = strconv.Atoi(raw["video_preset_"+id+"_"+key])
			if *dest == 0 {
				*dest = int(base[key].(float64))
			}
		}
		if !p.valid() {
			p = profile{Bitrate: int(base["video_bit_rate"].(float64)), Size: int(base["max_size"].(float64)), FPS: int(base["max_fps"].(float64))}
		}
		q.labels[id] = catalog.Video["profile_labels"].(M)[id].(string)
		q.profiles[id] = p
	}
	var custom map[string]profile
	if json.Unmarshal([]byte(raw["video_custom_profiles"]), &custom) == nil {
		for id, p := range custom {
			if _, exists := q.profiles[id]; !exists && p.valid() && id != "emergency" && id != "" {
				q.order = append(q.order, id)
				q.profiles[id] = p
				q.labels[id] = p.Label
			}
		}
		sort.Strings(q.order[len(builtin):])
	}
	q.enabled = choices(raw["video_enabled_presets"], q.order)
	if len(q.enabled) == 0 {
		q.enabled = builtin
	}
	q.configured = raw["video_default_preset"]
	if q.configured == "" {
		q.configured = raw["video_profile"]
	}
	q.reason = "configured"
	for _, id := range q.enabled {
		p := q.profiles[id]
		if !p.Fullscreen && (q.def == "" || id == q.configured) {
			q.def = id
		}
		if min(p.Size, q.limit) >= 1280 && (q.full == "" || p.Size > q.profiles[q.full].Size) {
			q.full = id
		}
	}
	for _, id := range []string{raw["video_fullscreen_profile"], "sharp", "balanced"} {
		if slices.Contains(q.enabled, id) && min(q.profiles[id].Size, q.limit) >= 1280 {
			q.full = id
			break
		}
	}
	if q.def != q.configured {
		q.reason = "default_unavailable"
	}
	if q.def == "" {
		q.def = "emergency"
		q.reason = "no_projection_presets"
		q.profiles[q.def] = profile{Size: 640, FPS: 15, Bitrate: 800000}
	}
	q.tier = strings.TrimPrefix(raw["video_bandwidth_profile"], "h264:")
	if q.tier == "" {
		q.tier = raw["video_bandwidth_preset"]
	}
	q.defaults = q.option(q.def, raw["scrcpy_stream_mode"])
	q.current = q.defaults
	if user != "" {
		var mode string
		e = s.db.QueryRow("SELECT profile,scrcpy_stream_mode FROM user_video_preferences WHERE username=?", user).Scan(&q.requested, &mode)
		if e != nil && e != sql.ErrNoRows {
			return q, e
		}
		if e == nil {
			if slices.Contains(q.enabled, q.requested) && !q.profiles[q.requested].Fullscreen {
				q.current = q.option(q.requested, mode)
				q.reason = "saved_preference"
			} else {
				q.reason = "saved_preference_unavailable"
			}
		}
	}
	return q, nil
}

// option clamps the long edge and honors allowed transport modes even for old preferences.
func (q qualitySettings) option(id, mode string) mirror.Options {
	if !slices.Contains(q.modes, mode) {
		mode = q.modes[0]
	}
	p := q.profiles[id]
	return mirror.Options{Profile: id, Bitrate: p.Bitrate, Size: min(q.limit, p.Size), FPS: p.FPS, Mode: mode, Auto: q.tier == "auto"}
}

// selectVideo limits workbench callers to enabled presets and the dedicated low-rate grid.
func (q qualitySettings) selectVideo(p M, grid bool) (mirror.Options, error) {
	o := q.current
	id, _ := p["profile"].(string)
	if id == "" {
		id, _ = p["video_profile"].(string)
	}
	if id == "grid" && grid {
		for k := range p {
			if k != "profile" && k != "max_fps" {
				return o, invalidVideo
			}
		}
		fps := 1
		if n, ok := p["max_fps"]; ok {
			var e error
			fps, e = strconv.Atoi(fmt.Sprint(n))
			if e != nil || fps < 1 || fps > 30 {
				return o, invalidVideo
			}
		}
		o.Profile = "grid"
		o.Size = 640
		o.Bitrate = 500000
		o.FPS = fps
		return o, nil
	}
	if id != "" {
		id = strings.TrimPrefix(id, "alas_")
		if !slices.Contains(q.enabled, id) || q.profiles[id].Fullscreen {
			return o, invalidVideo
		}
		o = q.option(id, o.Mode)
	}
	if v, ok := p["fullscreen"].(bool); ok && v && q.full != "" {
		o = q.option(q.full, o.Mode)
	}
	if p["custom"] == true {
		return o, invalidVideo
	}
	for key, n := range map[string]int{"video_bit_rate": o.Bitrate, "max_size": o.Size, "max_fps": o.FPS} {
		if raw, ok := p[key]; ok && fmt.Sprint(raw) != strconv.Itoa(n) {
			return o, invalidVideo
		}
	}
	for _, key := range []string{"scrcpy_stream_mode", "stream_mode"} {
		if mode, ok := p[key].(string); ok && mode != "" {
			if !slices.Contains(q.modes, mode) {
				return o, invalidVideo
			}
			o.Mode = mode
		}
	}
	for _, key := range []string{"adaptive", "fullscreen", "custom", "save_preference"} {
		if v, ok := p[key]; ok {
			if _, ok = v.(bool); !ok {
				return o, invalidVideo
			}
		}
	}
	return o, nil
}

// savePreference writes the same projection used by the Python fallback.
func (s *Server) savePreference(user string, o mirror.Options) error {
	if o.Profile == "grid" || o.Profile == "emergency" {
		return invalidVideo
	}
	_, e := s.db.Exec(`INSERT OR REPLACE INTO user_video_preferences(username,profile,adaptive,video_bit_rate,max_size,max_fps,scrcpy_stream_mode,updated_at)
 VALUES(?,?,0,?,?,?,?,unixepoch())`, user, o.Profile, o.Bitrate, o.Size, o.FPS, o.Mode)
	return e
}

// viewerPolicy decodes the viewer timers stored as settings strings.
func (q qualitySettings) viewerPolicy() M {
	out := M{}
	for k, val := range q.settings {
		if !strings.HasPrefix(k, "viewer_") && k != "auto_stop_minutes" && k != "max_session_minutes" && k != "control_idle_minutes" && k != "disconnect_seconds" && k != "unwatched_seconds" {
			continue
		}
		if n, e := strconv.Atoi(val); e == nil {
			out[k] = n
		} else if b, e := strconv.ParseBool(val); e == nil {
			out[k] = b
		}
	}
	if out["viewer_stop_settings_synced"] == true {
		out["viewer_blur_stop_minutes"] = out["viewer_hidden_stop_minutes"]
		out["viewer_blur_stop_enabled"] = out["viewer_hidden_stop_enabled"]
	}
	return out
}

// payload builds both quality views from the same resolved allowlist and cap.
func (q qualitySettings) payload(admin bool) M {
	out := maps.Clone(catalog.Video)
	profiles := map[string]profile{}
	labels := map[string]string{}
	custom := map[string]profile{}
	var builtins, customRows, items = []M{}, []M{}, []M{}
	for _, id := range q.order {
		p := q.profiles[id]
		edge := min(p.Size, q.limit)
		w, h := p.Width, p.Height
		if w == 0 {
			w = p.Size
		}
		if h == 0 {
			h = int(math.Round(float64(p.Size) * 9 / 16))
		}
		scale := float64(edge) / float64(p.Size)
		w = int(math.Round(float64(w) * scale))
		h = int(math.Round(float64(h) * scale))
		enabled := slices.Contains(q.enabled, id)
		built := slices.Contains(builtin, id)
		p.Size = edge
		if admin || enabled && !p.Fullscreen {
			profiles[id] = p
			labels[id] = q.labels[id]
		}
		row := M{"id": id, "preset_id": id, "name": q.labels[id], "display_name": q.labels[id], "builtin": built, "editable": true, "readonly": false, "enabled": enabled, "is_default": q.def == id, "fullscreen_only": p.Fullscreen, "projection_allowed": enabled && !p.Fullscreen, "fullscreen_allowed": enabled && edge >= 1280, "width": w, "height": h, "max_size": edge, "fps": p.FPS, "max_fps": p.FPS, "video_bit_rate": p.Bitrate, "bitrate_mbps": float64(p.Bitrate) / 1e6}
		if built {
			row["kind"] = "builtin"
			builtins = append(builtins, row)
		} else {
			row["kind"] = "custom"
			customRows = append(customRows, row)
			custom[id] = p
		}
		items = append(items, row)
	}
	maps.Copy(out, q.viewerPolicy())
	out["ok"] = true
	out["profiles"] = profiles
	out["profile_labels"] = labels
	out["enabled_presets"] = q.enabled
	out["preset_catalog"] = items
	out["stream_mode"] = q.current.Mode
	out["enabled_stream_modes"] = q.modes
	out["defaults"] = q.defaults
	out["preferences"] = q.current
	out["effective"] = q.current
	out["video_mode"] = "normal"
	out["configured_default_preset_id"] = q.configured
	out["configured_default_preset"] = q.configured
	out["default_preset"] = q.def
	out["default_preset_id"] = q.def
	out["selected_preset_id"] = q.current.Profile
	out["effective_preset_id"] = q.current.Profile
	out["selected_preset_name"] = q.labels[q.current.Profile]
	out["requested_preset_id"] = q.requested
	out["has_user_preference"] = q.requested != ""
	out["fullscreen_profile"] = q.full
	out["max_size_limit"] = q.limit
	out["fallback_reason"] = q.reason
	out["default_preset_fallback_reason"] = q.reason
	out["using_emergency_preset"] = q.def == "emergency"
	out["bandwidth_preset"] = q.tier
	out["bandwidth_profile_id"] = ""
	out["bandwidth_profile"] = nil
	if q.tier != "" {
		id := "h264:" + q.tier
		out["bandwidth_profile_id"] = id
		out["bandwidth_profile"] = M{"id": id, "codec": "h264", "tier": q.tier, "legacy_key": q.tier}
	}
	if admin {
		out["settings"] = q.settings
		out["stored_profiles"] = q.profiles
		out["custom_profiles"] = custom
		out["presets"] = items
		out["items"] = items
		out["builtin_presets"] = builtins
		out["custom_presets"] = customRows
	} else {
		limits := maps.Clone(out["limits"].(M))
		limits["max_size"] = []int{640, q.limit}
		out["limits"] = limits
		delete(out, "bandwidth_recommendations")
	}
	return out
}

// videoUpdates validates all submitted catalog references before saving a partial administrator update.
func videoUpdates(q qualitySettings, p M) (map[string]string, error) {
	updates := map[string]string{}
	for k, v := range p {
		switch k {
		case "default_preset", "default_preset_id", "video_default_preset", "profile":
			id := fmt.Sprint(v)
			if !slices.Contains(q.order, id) || q.profiles[id].Fullscreen {
				return nil, invalidVideo
			}
			updates["video_default_preset"] = id
			updates["video_profile"] = id
		case "enabled_presets", "enabled_stream_modes":
			list, ok := v.([]any)
			if !ok || len(list) == 0 {
				return nil, invalidVideo
			}
			values := []string{}
			valid := q.order
			target := "video_enabled_presets"
			if k == "enabled_stream_modes" {
				valid = []string{"raw", "protocol", "legacy"}
				target = "scrcpy_enabled_stream_modes"
			}
			for _, x := range list {
				id := fmt.Sprint(x)
				if !slices.Contains(valid, id) {
					return nil, invalidVideo
				}
				values = append(values, id)
			}
			updates[target] = strings.Join(values, ",")
		case "fullscreen_profile", "video_fullscreen_profile":
			id := fmt.Sprint(v)
			if id != "" && q.profiles[id].Size < 1280 {
				return nil, invalidVideo
			}
			updates["video_fullscreen_profile"] = id
		case "stream_mode", "scrcpy_stream_mode":
			if !slices.Contains([]string{"raw", "protocol", "legacy"}, fmt.Sprint(v)) {
				return nil, invalidVideo
			}
			updates["scrcpy_stream_mode"] = fmt.Sprint(v)
		case "max_size_limit", "video_max_size_limit":
			n, e := strconv.Atoi(fmt.Sprint(v))
			if e != nil || n < 640 || n > 1920 {
				return nil, invalidVideo
			}
			updates["video_max_size_limit"] = fmt.Sprint(n)
		case "bandwidth_profile", "bandwidth_profile_id", "bandwidth_preset":
			if obj, ok := v.(M); ok {
				v = obj["id"]
			}
			id := strings.TrimPrefix(fmt.Sprint(v), "h264:")
			if id != "" && id != "auto" && catalog.Video["bandwidth_recommendations"].(M)[id] == nil {
				return nil, invalidVideo
			}
			updates["video_bandwidth_preset"] = id
			if id != "" {
				id = "h264:" + id
			}
			updates["video_bandwidth_profile"] = id
		default:
			if strings.HasPrefix(k, "viewer_") && q.settings[k] != "" || k == "max_session_minutes" || k == "auto_stop_minutes" || k == "control_idle_minutes" || k == "disconnect_seconds" || k == "unwatched_seconds" {
				if q.settings[k] == "true" || q.settings[k] == "false" {
					if _, ok := v.(bool); !ok {
						return nil, invalidVideo
					}
				} else if n, e := strconv.Atoi(fmt.Sprint(v)); e != nil || n < 0 || n > 86400 {
					return nil, invalidVideo
				}
				updates[k] = fmt.Sprint(v)
			}
		}
	}
	if len(updates) == 0 {
		return nil, invalidVideo
	}
	return updates, nil
}

// quality handles both preference requests and administrative catalog reads.
func (s *Server) quality(w http.ResponseWriter, r *http.Request) {
	user := current(r).Name
	admin := strings.HasPrefix(r.URL.Path, "/api/admin/")
	if admin {
		if r.Method == "PUT" {
			s.settingsMu.Lock()
			defer s.settingsMu.Unlock()
		}
		user = ""
	}
	q, e := s.loadQuality(user)
	if e != nil {
		fail(w, 503, "quality unavailable")
		return
	}
	if r.Method == "PUT" {
		var p M
		if !body(w, r, &p) {
			return
		}
		if admin {
			var updates map[string]string
			updates, e = videoUpdates(q, p)
			if e == nil {
				e = s.db.Save(updates)
			}
			current(r).action = "video_settings_update"
		} else {
			var o mirror.Options
			o, e = q.selectVideo(p, false)
			if e == nil {
				e = s.savePreference(user, o)
			}
			current(r).action = "video_preference_save"
		}
		if e == invalidVideo {
			fail(w, 400, "invalid video settings")
			return
		}
		if e == nil {
			q, e = s.loadQuality(user)
		}
		if e != nil {
			fail(w, 503, "quality unavailable")
			return
		}
	}
	if admin && r.URL.Path == "/api/admin/video" {
		// The legacy editor expects a settings snapshot. Keep protected values out of this response.
		rows, err := storage.Rows(s.db, `SELECT key,value FROM settings WHERE key IN (
			'auto_stop_time','alas_enabled','alas_base_url','alas_current_config','workbench_alas_visible','alas_feature_switches',
			'ui_system_name','ui_language','ui_theme_mode','expiry_reminder_days','stop_alas_on_expiry','log_retention_days',
			'access_log_enabled','access_retention_days','_access_log_dropped_total','_access_log_last_drop_ts')`)
		if err != nil {
			fail(w, 503, "settings unavailable")
			return
		}
		for _, row := range rows {
			q.settings[row["key"].(string)] = row["value"].(string)
		}
		q.settings["alas_token"] = ""
		maps.Copy(q.settings, s.geoPolicy(nil))
	}
	reply(w, 200, q.payload(admin))
}
