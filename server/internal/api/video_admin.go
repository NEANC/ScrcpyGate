package api

import (
	"encoding/json"
	"fmt"
	"github.com/go-chi/chi/v5"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var slug = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

// profileForm normalizes the administrator form into the same stored preset shape.
func profileForm(p M) (profile, bool) {
	first := func(names ...string) string {
		for _, k := range names {
			if v, ok := p[k]; ok {
				return fmt.Sprint(v)
			}
		}
		return ""
	}
	var v profile
	v.Label = strings.TrimSpace(first("name", "label"))
	v.Width, _ = strconv.Atoi(first("width"))
	v.Height, _ = strconv.Atoi(first("height"))
	v.Size = max(v.Width, v.Height)
	v.FPS, _ = strconv.Atoi(first("fps", "max_fps"))
	if mbps := first("bitrate", "bitrate_mbps"); mbps != "" {
		n, _ := strconv.ParseFloat(mbps, 64)
		v.Bitrate = int(math.RoundToEven(n * 1e6))
	} else {
		v.Bitrate, _ = strconv.Atoi(first("video_bit_rate"))
	}
	v.Fullscreen, _ = p["fullscreen_only"].(bool)
	return v, v.valid() && v.Width > 0 && v.Height > 0 && v.Label != "" && len([]rune(v.Label)) <= 32
}

// preset stores catalog edits and fallback references together so the default never points at a removed preset.
func (s *Server) preset(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "preset_id")
	reset := strings.HasSuffix(r.URL.Path, "/reset")
	var v profile
	if !reset && r.Method != "DELETE" {
		var p M
		if !body(w, r, &p) {
			return
		}
		var ok bool
		v, ok = profileForm(p)
		if !ok {
			fail(w, 400, "invalid custom preset")
			return
		}
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	q, e := s.loadQuality("")
	if e != nil {
		fail(w, 503, "quality unavailable")
		return
	}
	changes := map[string]string{}
	custom := map[string]profile{}
	for _, name := range q.order[len(builtin):] {
		custom[name] = q.profiles[name]
	}
	switch {
	case reset:
		if !slices.Contains(builtin, id) {
			fail(w, 400, "builtin preset required")
			return
		}
		for _, k := range []string{"max_size", "max_fps", "video_bit_rate"} {
			changes["video_preset_"+id+"_"+k] = strconv.Itoa(int(catalog.Video["profiles"].(M)[id].(M)[k].(float64)))
		}
		current(r).action = "video_preset_reset"
	case r.Method == "POST":
		base := strings.ToLower(strings.Trim(slug.ReplaceAllString(v.Label, "_"), "_-"))
		if base == "" || base[0] < 'a' || base[0] > 'z' {
			base = "custom_" + base
		}
		base = base[:min(len(base), 24)]
		id = base
		for i := 2; slices.Contains(q.order, id) || id == "emergency" || id == "grid"; i++ {
			id = base + "_" + strconv.Itoa(i)
		}
		custom[id] = v
		current(r).action = "video_preset_create"
	default:
		if _, ok := custom[id]; !ok {
			fail(w, 404, "custom preset not found")
			return
		}
		if r.Method == "DELETE" {
			current(r).action = "video_preset_delete"
			delete(custom, id)
			q.enabled = slices.DeleteFunc(q.enabled, func(name string) bool { return name == id })
			changes["video_enabled_presets"] = strings.Join(q.enabled, ",")
			if q.settings["video_fullscreen_profile"] == id {
				changes["video_fullscreen_profile"] = ""
			}
		} else {
			current(r).action = "video_preset_update"
			custom[id] = v
		}
		if q.configured == id && (r.Method == "DELETE" || v.Fullscreen) {
			fallback := "balanced"
			for _, name := range q.enabled {
				if name != id && !q.profiles[name].Fullscreen {
					fallback = name
					break
				}
			}
			changes["video_default_preset"], changes["video_profile"] = fallback, fallback
		}
	}
	if !reset {
		raw, _ := json.Marshal(custom)
		changes["video_custom_profiles"] = string(raw)
	}
	if s.db.Save(changes) != nil {
		fail(w, 503, "preset save failed")
		return
	}
	q, e = s.loadQuality("")
	if e != nil {
		fail(w, 503, "quality unavailable")
		return
	}
	out := q.payload(true)
	if reset {
		out["reset_preset_id"] = id
	}
	for _, item := range out["presets"].([]M) {
		if item["id"] == id {
			out["preset"] = item
		}
	}
	reply(w, 200, out)
}

// videoStatus aggregates live queue metrics and defers resets where other viewers would be interrupted.
func (s *Server) videoStatus(w http.ResponseWriter, r *http.Request) {
	rows, e := s.deviceList(current(r), true)
	if e != nil {
		fail(w, 503, "devices unavailable")
		return
	}
	now := time.Now().Unix()
	out := M{"ok": true, "updatedAt": now}
	if r.Method == "POST" {
		q, e := s.loadQuality("")
		if e != nil {
			fail(w, 503, "quality unavailable")
			return
		}
		current(r).action = "video_restart"
		changes := map[string][]M{"restarted": {}, "deferred": {}, "failed": {}}
		for _, d := range rows {
			id := d["real_device_id"].(string)
			session := s.mirrors.Session(id)
			if session == nil || !session.Running() {
				continue
			}
			item := M{"device_id": d["public_id"]}
			kind := "failed"
			if device, e := s.devices.Get(id); e == nil {
				effective := s.captureOptions(device, q.limited(q.defaults))
				result := session.Restart(device, effective)
				item["viewer_count"] = result["viewer_count"]
				if result["deferred"] == true {
					kind = "deferred"
				} else if result["restarted"] == true {
					kind = "restarted"
					item["stream_mode"] = effective.Mode
				}
			}
			if kind == "failed" {
				item["error"] = "restart failed"
			}
			changes[kind] = append(changes[kind], item)
		}
		for k, list := range changes {
			out[k] = list
		}
		out["ok"] = len(changes["failed"]) == 0
	}
	clients := s.viewers(rows)
	devices := []M{}
	mode, health := "none", "idle"
	var started, lastKey, queued int64
	var drops uint64
	var frames, peak, running, parseFailures, discarded, resyncs int
	var messages []string
	var generation, sequence uint32
	for _, d := range rows {
		session := s.mirrors.Session(d["real_device_id"].(string))
		if session == nil {
			continue
		}
		snap := session.Snapshot(d["public_id"].(string))
		snap["mode"], snap["health"], snap["queue_bytes"], snap["drops"] = snap["stream_mode"], snap["stream_health"], snap["client_queue_bytes"], snap["client_drops"]
		devices = append(devices, snap)
		if msg, _ := snap["last_error"].(string); msg != "" && len(messages) < 5 {
			messages = append(messages, fmt.Sprintf("%s: %s", d["public_id"], msg))
		}
		parseFailures += snap["parse_failures"].(int)
		discarded += snap["discarded_frames"].(int)
		resyncs += snap["resync_count"].(int)
		if snap["running"] != true {
			continue
		}
		running++
		if health == "idle" {
			health = "healthy"
		}
		if snap["health"] != "healthy" {
			health = "degraded"
		}
		if mode == "none" {
			mode = snap["mode"].(string)
		} else if mode != snap["mode"] {
			mode = "mixed"
		}
		at := snap["stream_started_at"].(int64)
		if started == 0 || at < started {
			started = at
		}
		if key := snap["last_keyframe_at"].(int64); key >= lastKey {
			lastKey = key
			generation = snap["config_generation"].(uint32)
			sequence = snap["frame_sequence"].(uint32)
		}
		drops += snap["drops"].(uint64)
		queued += snap["queue_bytes"].(int64)
		peak = max(peak, snap["cache_peak_bytes"].(int))
	}
	state := "正常"
	for _, v := range clients {
		frames += v["queue_size"].(int)
		if v["needs_keyframe"] == true {
			state = "等待关键帧"
		}
	}
	status := M{"status": health, "ok": health == "healthy", "mode": mode, "clientCount": len(clients), "queueFrames": frames, "queueBytes": float64(queued) / 1024, "queueState": state, "droppedFrames": drops, "cachePeak": float64(peak) / 1024, "generation": generation, "frameSequence": sequence, "message": fmt.Sprintf("%d 路视频流运行中", running), "uptime": 0, "keyframeAge": nil}
	status["parseFailures"], status["discardedFrames"], status["resyncCount"] = parseFailures, discarded, resyncs
	text := strings.Join(messages, "；")
	status["error"], status["errorDetail"], status["recoveryDetail"] = text, text, "指标来自当前运行会话"
	status["recovery"] = "恢复中"
	if health == "healthy" {
		status["recovery"] = "无需恢复"
	}
	if running == 0 {
		status["message"], status["recovery"] = "暂无视频流", "等待视频流"
	}
	if started > 0 {
		status["uptime"] = max(0, now-started)
	}
	if lastKey > 0 {
		status["keyframeAge"] = max(0, now-lastKey)
	}
	out["status"], out["devices"], out["clients"] = status, devices, clients
	reply(w, 200, out)
}
