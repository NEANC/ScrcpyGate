package api

import (
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"maps"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"
)

var siteKeys = map[string]string{"systemName": "ui_system_name", "language": "ui_language", "themeMode": "ui_theme_mode", "expiryReminderDays": "expiry_reminder_days", "stopAlasOnExpiry": "stop_alas_on_expiry", "logRetentionDays": "log_retention_days", "runtimeRetentionDays": "runtime_retention_days", "accessLogEnabled": "access_log_enabled", "accessRetentionDays": "access_retention_days", "geoMode": "geo_mode", "geoAllowedCountries": "geo_allowed_countries", "geoUnknownAction": "geo_unknown_action", "geoAllowCidrs": "geo_allow_cidrs"}
var siteDefaults = M{"systemName": "ScrcpyGate", "language": "", "themeMode": "system", "expiryReminderDays": 3, "stopAlasOnExpiry": false, "logRetentionDays": 30, "runtimeRetentionDays": 30, "accessLogEnabled": true, "accessRetentionDays": 7, "geoMode": "off", "geoAllowedCountries": "CN", "geoUnknownAction": "deny", "geoAllowCidrs": ""}

// siteValues converts stored strings to the types consumed by the administration form.
func (s *Server) siteValues() M {
	values := maps.Clone(siteDefaults)
	for key, name := range siteKeys {
		fallback := fmt.Sprint(values[key])
		if strings.HasPrefix(name, "geo_") {
			fallback = s.cfg.String(strings.ToUpper(name), fallback)
		}
		raw := s.db.Setting(name, fallback)
		switch values[key].(type) {
		case bool:
			if v, e := strconv.ParseBool(raw); e == nil {
				values[key] = v
			}
		case int:
			if n, e := strconv.Atoi(raw); e == nil {
				values[key] = n
			}
		default:
			values[key] = raw
		}
	}
	if values["themeMode"] == "system" {
		values["themeMode"] = "auto"
	}
	if values["language"] == "" {
		values["language"] = "zh-CN"
	}
	return values
}

// geoList normalizes individual exceptions without silently accepting a default route.
func geoList(raw string, countries bool) (string, bool) {
	if countries && len(raw) > 600 || len(raw) > 2000 {
		return "", false
	}
	items := []string{}
	for _, part := range strings.Split(strings.ReplaceAll(raw, "，", ","), ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if countries {
			part = strings.ToUpper(part)
			if len(part) != 2 || part[0] < 'A' || part[0] > 'Z' || part[1] < 'A' || part[1] > 'Z' {
				return "", false
			}
		} else {
			if ip, e := netip.ParseAddr(part); e == nil && ip.Zone() == "" {
				part = netip.PrefixFrom(ip, ip.BitLen()).String()
			}
			net, e := netip.ParsePrefix(part)
			if e != nil || net.Bits() == 0 {
				return "", false
			}
			part = net.Masked().String()
		}
		if !slices.Contains(items, part) {
			items = append(items, part)
		}
	}
	return strings.Join(items, ","), len(items) <= 250 && (countries || len(items) <= 64)
}

// siteUpdates admits only the documented UI keys. Secrets are not part of this contract.
func siteUpdates(input M) (map[string]string, bool) {
	changes := map[string]string{}
	for key, name := range siteKeys {
		v, ok := input[key]
		if !ok {
			continue
		}
		raw := strings.TrimSpace(fmt.Sprint(v))
		valid := true
		switch key {
		case "systemName":
			_, valid = v.(string)
			valid = valid && len([]rune(raw)) <= 64
		case "language":
			valid = raw == "" || raw == "zh-CN" || raw == "en-US"
		case "themeMode":
			if raw == "auto" {
				raw = "system"
			}
			valid = slices.Contains([]string{"system", "light", "dark"}, raw)
		case "expiryReminderDays":
			n, e := strconv.Atoi(raw)
			valid = e == nil && n >= 0 && n <= 90
		case "accessLogEnabled", "stopAlasOnExpiry":
			b, e := strconv.ParseBool(raw)
			raw = strconv.FormatBool(b)
			valid = e == nil
		case "logRetentionDays", "runtimeRetentionDays", "accessRetentionDays":
			valid = slices.Contains([]string{"0", "1", "3", "7", "15", "30"}, raw)
		case "geoMode":
			valid = raw == "off" || raw == "observe" || raw == "enforce"
		case "geoUnknownAction":
			valid = raw == "allow" || raw == "deny"
		case "geoAllowedCountries", "geoAllowCidrs":
			raw, valid = geoList(raw, key == "geoAllowedCountries")
		}
		if !valid {
			return nil, false
		}
		changes[name] = raw
	}
	return changes, true
}

const videoExportKeys = "video_profile video_bit_rate max_size max_fps scrcpy_stream_mode scrcpy_enabled_stream_modes video_enabled_presets video_bandwidth_preset video_max_size_limit video_fullscreen_profile auto_stop_minutes max_session_minutes"

// siteExport selects only public configuration fields and references.
func (s *Server) siteExport(w http.ResponseWriter) {
	q, e := s.loadQuality("")
	if e != nil {
		fail(w, 503, "video unavailable")
		return
	}
	v, e := s.runtimeSettings()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	video := q.viewerPolicy()
	for _, k := range strings.Fields(videoExportKeys) {
		video[k] = q.settings[k]
	}
	menu := s.workbenchMenu(false)
	reply(w, 200, M{"settings": s.siteValues(), "video": video, "alas": v.public(), "workbench": M{"features": menu["features"], "layout": menu["layout"]}, "exportedAt": time.Now().Unix(), "filename": "scrcpygate-config.json"})
}

// importVideo reuses the full editor's validation after decoding legacy CSV selections.
func (s *Server) importVideo(data M) (map[string]string, bool) {
	q, e := s.loadQuality("")
	if e != nil {
		return nil, false
	}
	options := M{}
	values := map[string]string{}
	for k, v := range data {
		if v == nil || v == "" {
			continue
		}
		raw := fmt.Sprint(v)
		switch k {
		case "video_profile":
			options["profile"] = v
		case "video_enabled_presets", "scrcpy_enabled_stream_modes":
			var list []any
			for _, name := range strings.Split(raw, ",") {
				list = append(list, strings.TrimSpace(name))
			}
			if k == "video_enabled_presets" {
				options["enabled_presets"] = list
			} else {
				options["enabled_stream_modes"] = list
			}
		case "video_bandwidth_preset":
			options["bandwidth_preset"] = v
		case "max_fps", "max_size", "video_bit_rate", "max_session_minutes", "auto_stop_minutes":
			bounds := map[string][2]int{"max_fps": {1, 240}, "max_size": {640, 1920}, "video_bit_rate": {100000, 10000000}, "max_session_minutes": {0, 10080}, "auto_stop_minutes": {0, 1440}}[k]
			n, e := strconv.Atoi(raw)
			if e != nil || n < bounds[0] || n > bounds[1] {
				return nil, false
			}
			values[k] = raw
		default:
			options[k] = v
		}
	}
	if len(options) > 0 {
		edits, e := videoUpdates(q, options)
		if e != nil {
			return nil, false
		}
		maps.Copy(values, edits)
	}
	return values, true
}

// importSections validates all sections before the first write and prevents credential redirection.
func (s *Server) importSections(payload M, changes map[string]string) (M, bool) {
	sections := []string{"settings"}
	info := M{}
	for _, key := range []string{"video", "alas", "workbench"} {
		if payload[key] == nil {
			continue
		}
		data, ok := payload[key].(M)
		if !ok {
			return nil, false
		}
		if len(data) == 0 {
			continue
		}
		values := map[string]string{}
		switch key {
		case "video":
			values, ok = s.importVideo(data)
		case "workbench":
			values, ok = menuUpdates(s.workbenchMenu(true), data)
		case "alas":
			v, e := s.runtimeSettings()
			if e != nil {
				return nil, false
			}
			for k, raw := range data {
				switch k {
				case "token", "api_token", "clear_token":
					return nil, false
				case "base_url":
					addr, valid := raw.(string)
					if !valid {
						return nil, false
					}
					if addr == "" {
						addr = alas.DefaultURL
					}
					c, e := alas.NewClient(addr, "")
					if e != nil || c.Base != v.client.Base && (v.token != "" || v.keyFailed) {
						return nil, false
					}
					values["alas_base_url"] = c.Base
				case "enabled", "workbench_alas_visible":
					b, valid := raw.(bool)
					if !valid {
						return nil, false
					}
					if k == "enabled" {
						k = "alas_enabled"
					}
					values[k] = strconv.FormatBool(b)
				}
			}
		}
		if !ok {
			return nil, false
		}
		maps.Copy(changes, values)
		sections = append(sections, key)
		info[key+"_fields"] = slices.Sorted(maps.Keys(values))
	}
	info["applied_sections"] = sections
	return info, true
}

// siteSettings keeps UI changes, policy checks and multi-section imports under one writer lock.
func (s *Server) siteSettings(w http.ResponseWriter, r *http.Request) {
	op := strings.TrimPrefix(r.URL.Path, "/api/admin/settings")
	if op == "/export" {
		s.siteExport(w)
		return
	}
	result := M{}
	if r.Method != "GET" {
		if op == "/restart" {
			fail(w, 400, "maintenance unsupported")
			return
		}
		var p M
		if op != "/reset" && !body(w, r, &p) {
			return
		}
		s.settingsMu.Lock()
		defer s.settingsMu.Unlock()
		u := current(r)
		if op == "/maintenance" {
			switch p["action"] {
			case "clean-sessions":
				devices, e := s.deviceList(u, true)
				if e != nil {
					fail(w, 503, "devices unavailable")
					return
				}
				stopped := 0
				for _, d := range devices {
					if session := s.mirrors.Session(d["real_device_id"].(string)); session != nil && session.Running() {
						session.Stop()
						stopped++
					}
				}
				result["stopped"], result["failed"] = stopped, 0
			case "reload-config":
				if s.cfg.Apply([]byte(s.db.Setting("runtime_options_v1", "{}"))) != nil {
					fail(w, 400, "invalid configuration")
					return
				}
			default:
				fail(w, 400, "maintenance unsupported")
				return
			}
			result["ok"], result["action"] = true, p["action"]
			u.action = "ui_settings_maintenance"
		} else {
			input := p
			u.action = "ui_settings_update"
			if op == "/reset" {
				input = siteDefaults
				u.action = "ui_settings_reset"
			}
			if op == "/import" {
				input, _ = p["settings"].(M)
				u.action = "ui_settings_import"
				s.alasWrite.Lock()
				defer s.alasWrite.Unlock()
			}
			changes, ok := siteUpdates(input)
			if input == nil || !ok {
				fail(w, 400, "invalid settings")
				return
			}
			if op == "/import" {
				result["imported"], ok = s.importSections(p, changes)
				if !ok {
					fail(w, 400, "invalid configuration")
					return
				}
			}
			if !s.geoSafe(w, u.ip, changes, p["geoConfirmSelfLock"] == true) {
				return
			}
			if e := s.db.Save(changes); e != nil {
				fail(w, 503, "settings unavailable")
				return
			}
		}
	}
	now := time.Now()
	result["settings"] = s.siteValues()
	result["serverTime"], result["updatedAt"], result["timezone"] = now.Unix(), now.Unix(), now.Format("MST")
	result["system"] = M{"version": s.version, "build": ""}
	result["version"] = s.version
	result["health"] = M{"service": M{"status": "ok", "label": "运行中"}}
	reply(w, 200, result)
}
