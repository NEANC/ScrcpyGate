package api

import (
	"context"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/framebus"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"github.com/go-chi/chi/v5"
	"net/http"
	"strings"
	"time"
)

// mirrorRoutes keeps media, device commands and viewer administration under the same auth middleware.
func (s *Server) mirrorRoutes(r chi.Router) {
	const d = "/api/devices/{device_id}/"
	for _, op := range []string{"start", "stop", "stop-self", "idle-stop"} {
		r.Post(d+"mirror/"+op, s.mirrorRequest)
	}
	r.Put(d+"mirror/settings", s.mirrorRequest)
	r.Post(d+"mirror/frame", s.frameBusImage)
	for _, op := range []string{"acquire", "release", "takeover"} {
		r.Post(d+"control/"+op, s.controlRequest)
	}
	r.Get(d+"wheel-mode", s.wheelMode)
	r.Get("/ws/devices/{device_id}/video", s.mediaSocket)
	r.Get("/ws/devices/{device_id}/control", s.mediaSocket)
	r.Get("/api/admin/sessions", s.adminViewers)
	r.Post("/api/admin/devices/{device_id}/viewers/{client_id}/disconnect", s.adminViewers)
	r.Post("/api/admin/devices/{device_id}/control/transfer", s.adminViewers)
}

// MonitorMirrors releases abandoned reservations even when the upstream has stopped publishing.
func (s *Server) MonitorMirrors(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-tick.C:
			s.mirrors.Expire(now)
		}
	}
}

// captureOptions adjusts the effective capture without changing saved scrcpy presets.
func (s *Server) captureOptions(d device.Device, o mirror.Options) mirror.Options {
	if framebus.Directory(s.cfg, d.Address) == "" {
		return o
	}
	cfg := s.devices.Encoder(d.ID)
	if framebus.VideoEnabled(cfg, d.Address) {
		o = o.ForFrameBus()
		o.Bitrate = min(o.Bitrate, s.cfg.Rate("max_mbps", 10000000), cfg.Rate("max_mbps", 10000000))
	}
	return o
}

// openCapture rechecks the actual target after obtaining the per-device startup lock.
func (s *Server) openCapture(ctx context.Context, d device.Device, o mirror.Options) (*mirror.Source, error) {
	latest, e := s.devices.Get(d.ID)
	if e != nil || !latest.Enabled || latest.Address != d.Address {
		return nil, errors.New("device changed")
	}
	cfg := s.devices.Encoder(d.ID)
	o.Bitrate = min(o.Bitrate, s.cfg.Rate("max_mbps", 10000000), cfg.Rate("max_mbps", 10000000))
	if framebus.VideoEnabled(cfg, d.Address) != o.FrameBus {
		return nil, errors.New("video source changed")
	}
	if o.FrameBus {
		return mirror.Open(ctx, cfg, s.root, device.ADB{}, d, device.Status{}, o, nil)
	}
	st := s.devices.CheckCapture(ctx, d.ID)
	if !st.OK {
		return nil, errors.New("device not ready")
	}
	return mirror.Open(ctx, cfg, s.root, s.devices.ADB, d, st, o, &s.rtcHub)
}

// limited enforces the selected network ceiling without modifying a saved preference.
func (q qualitySettings) limited(o mirror.Options) mirror.Options {
	group, _ := catalog.Video["bandwidth_recommendations"].(M)[q.tier].(M)
	ceiling := 0
	for _, entry := range group {
		ceiling = max(ceiling, int(entry.(M)["video_bit_rate"].(float64)))
	}
	if ceiling > 0 {
		o.Bitrate = min(o.Bitrate, ceiling)
	}
	return o
}

// revokeMedia leaves other devices and the page's ALAS exit grace untouched.
func (h *hub) revokeMedia(device, user string, controlOnly bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for p, active := range h.pages {
		if active && p.device == device && (p.user == user || user == "") && (!controlOnly || p.controlClient != "") {
			h.pages[p] = false
			close(p.revoked)
		}
	}
}

// refreshMedia promptly revokes automatic grants that vanished on an ALAS reassignment.
func (s *Server) refreshMedia(user string) {
	h := &s.live
	h.mu.Lock()
	devices := map[string]bool{}
	for p, active := range h.pages {
		if active && p.user == user && p.device != "" {
			if p.webUI {
				h.pages[p] = false
				close(p.revoked)
			} else {
				devices[p.device] = true
			}
		}
	}
	h.mu.Unlock()
	for id := range devices {
		if !s.canDevice(user, id, true) {
			h.revokeMedia(id, user, s.canDevice(user, id, false))
		}
	}
}

// retireDevice stops the old target before an edited device may be reused.
func (s *Server) retireDevice(id string) {
	s.live.revokeMedia(id, "", false)
	if session := s.mirrors.Session(id); session != nil {
		session.Stop()
	}
}

// mediaDevice checks permission even for HTTP control operations that have no video channel.
func (s *Server) mediaDevice(w http.ResponseWriter, r *http.Request, control bool) (device.Device, bool) {
	d, e := s.devices.Get(chi.URLParam(r, "device_id"))
	if e != nil {
		fail(w, 404, "device not found")
		return d, false
	}
	if !s.canDevice(current(r).Name, d.ID, control) {
		fail(w, 403, "device denied")
		return d, false
	}
	return d, true
}

// snapshot separates the identifier used in storage from the public browser key.
func (s *Server) snapshot(id string, session *mirror.Session) M {
	pub := s.db.PublicID(id)
	snap := session.Snapshot(pub)
	snap["control_lock"] = s.lockInfo(id).public(pub)
	snap["adb"] = statusPayload(pub, s.devices.Status(id))
	return snap
}

// deviceSessions indexes already authorized device rows without a second inventory query.
func deviceSessions(rows []M) M {
	out := M{}
	for _, row := range rows {
		if session, ok := row["session"].(M); ok {
			out[session["device_id"].(string)] = session
		}
	}
	return out
}

// publicSessions reuses the device list's visibility filter.
func (s *Server) publicSessions(u *request) M {
	rows, _ := s.deviceList(u, false)
	return deviceSessions(rows)
}

// viewers adds administrative details exclusively for the private device inventory.
func (s *Server) viewers(rows []M) []M {
	out := []M{}
	for _, row := range rows {
		id, _ := row["real_device_id"].(string)
		if session := s.mirrors.Session(id); session != nil {
			owner := s.lockInfo(id)
			for _, v := range session.Watchers() {
				user, client := session.Controller(v["client_id"].(string))
				v["has_control"] = owner.user != "" && user == owner.user && client == owner.client
				v["device_id"] = row["public_id"]
				v["device_name"] = row["name"]
				out = append(out, v)
			}
		}
	}
	return out
}

// adminViewers transfers to the associated control socket, never a username supplied by the caller.
func (s *Server) adminViewers(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		rows, e := s.deviceList(current(r), true)
		if e != nil {
			fail(w, 503, "devices unavailable")
			return
		}
		items := s.viewers(rows)
		reply(w, 200, M{"items": items, "sessions": items, "total": len(items)})
		return
	}
	d, ok := s.mediaDevice(w, r, true)
	if !ok {
		return
	}
	session := s.mirrors.Session(d.ID)
	if session == nil {
		fail(w, 404, "session not found")
		return
	}
	client := chi.URLParam(r, "client_id")
	transfer := client == ""
	if transfer {
		var p M
		if !body(w, r, &p) {
			return
		}
		client, _ = p["target_client_id"].(string)
		if client == "" {
			client, _ = p["targetClientId"].(string)
		}
		if client == "" {
			fail(w, 400, "missing viewer")
			return
		}
	}
	user, controller := session.Controller(client)
	if user == "" {
		fail(w, 404, "session not found")
		return
	}
	if transfer {
		if !s.canDevice(user, d.ID, true) {
			fail(w, 403, "device denied")
			return
		}
		m := s.lease(d.ID, user, controller, "takeover", false, nil)
		if m["ok"] != true {
			fail(w, 409, "control unavailable")
			return
		}
		s.announceLock(d.ID)
		reply(w, 200, m)
		return
	}
	if !session.Disconnect(user, client, "", false) {
		fail(w, 404, "session not found")
		return
	}
	s.release(d.ID, user, controller, false)
	reply(w, 200, M{"ok": true, "disconnected": M{"username": user, "client_id": client}})
}

// mirrorRequest preserves ephemeral fullscreen/grid switches and per-account preferences.
func (s *Server) mirrorRequest(w http.ResponseWriter, r *http.Request) {
	d, ok := s.mediaDevice(w, r, false)
	if !ok {
		return
	}
	u := current(r)
	p := M{}
	if r.ContentLength != 0 && !body(w, r, &p) {
		return
	}
	client, _ := p["client_id"].(string)
	token, _ := p["viewer_token"].(string)
	session := s.mirrors.Session(d.ID)
	result := M{"ok": true}
	op := r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:]
	u.action = "mirror_" + strings.ReplaceAll(op, "-", "_")
	switch op {
	case "stop":
		if session != nil {
			session.Stop()
		}
	case "idle-stop", "stop-self":
		idle := op == "idle-stop"
		if !idle && client == "" && token == "" {
			fail(w, 400, "missing viewer")
			return
		}
		// A normal socket close may remove the viewer before the HTTP cleanup arrives.
		result["stopped"] = session != nil && session.Disconnect(u.Name, client, token, idle)
		if !idle {
			result["viewer"] = M{"username": u.Name, "client_id": client}
		}
	default:
		q, e := s.loadQuality(u.Name)
		if e != nil {
			fail(w, 503, "quality unavailable")
			return
		}
		_, fullscreen := p["fullscreen"]
		if op == "settings" && fullscreen {
			p = M{"fullscreen": p["fullscreen"]}
		}
		o, e := q.selectVideo(p, op == "start")
		if e != nil {
			fail(w, 400, e.Error())
			return
		}
		if !fullscreen && (op == "settings" || p["save_preference"] == true) && o.Profile != "emergency" {
			if s.savePreference(u.Name, o) != nil {
				fail(w, 503, "preference unavailable")
				return
			}
		}
		effective := s.captureOptions(d, q.limited(o))
		if op == "settings" {
			result = M{"ok": true, "effective": effective, "deferred": false, "restarted": false, "viewer_count": 0}
			if session != nil {
				result = session.Change(d, effective, u.Name, client)
			}
			result["preferences"] = o
			result["fullscreen"] = p["fullscreen"] == true
			result["fullscreen_profile"] = ""
			if p["fullscreen"] == true {
				result["fullscreen_profile"] = q.full
			}
		} else {
			token, e = s.mirrors.Start(d, effective, u.Name)
			if e == nil && !s.canDevice(u.Name, d.ID, false) {
				s.mirrors.Session(d.ID).Disconnect(u.Name, "", token, true)
				fail(w, 403, "device denied")
				return
			}
			if e != nil {
				result = M{"ok": false, "adb_state": s.devices.Status(d.ID).State, "error": "stream start failed"}
			} else {
				result["viewer_token"] = token
				result["stopped"] = 0
				if v := r.URL.Query().Get("compact"); v == "1" || v == "true" {
					result["viewer_stop"] = q.viewerPolicy()
					result["sessions"] = M{s.db.PublicID(d.ID): s.snapshot(d.ID, s.mirrors.Session(d.ID))}
					reply(w, 200, result)
					return
				}
			}
		}
	}
	result["sessions"] = s.publicSessions(u)
	reply(w, 200, result)
}
