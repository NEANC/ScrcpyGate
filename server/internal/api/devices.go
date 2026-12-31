package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/framebus"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/notification"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"github.com/go-chi/chi/v5"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// MonitorDevices starts the sole ADB monitor in the serving process.
func (s *Server) MonitorDevices(ctx context.Context) { s.devices.Monitor(ctx) }

// statusPayload retains the ADB status vocabulary without exposing command output.
func statusPayload(id string, v device.Status) M {
	return M{"device_id": id, "adb_state": v.State, "state": v.State, "status_label": v.State, "adb_ok": v.OK, "ok": v.OK, "last_checked_at": v.Checked, "last_seen_at": v.Seen, "latency_ms": v.Latency, "detail": "", "last_error": ""}
}

// deviceChange enqueues a single offline event and sends only opaque references to authorized pages.
func (s *Server) deviceChange(d device.Device, old, next device.Status) {
	if old.OK && !next.OK && next.State != "disabled" && old.Checked != nil {
		q := notification.Queue{DB: s.db, Root: s.root}
		if e := q.Offline(d.ID, d.Name, *old.Checked); e != nil {
			slog.Error("offline event could not be queued")
		}
	}
	s.broadcastDevice(d.ID, statusPayload(s.db.PublicID(d.ID), next), "device_status")
}

// broadcastDevice never queues a notice for an unauthorized page or a media connection.
func (s *Server) broadcastDevice(id string, data M, kind string) {
	h := &s.live
	h.mu.Lock()
	pages := []*page{}
	for p, active := range h.pages {
		if active && !p.webUI && p.device == "" {
			pages = append(pages, p)
		}
	}
	h.mu.Unlock()
	if len(pages) == 0 {
		return
	}
	data["type"] = kind
	for _, p := range pages {
		if !s.canDevice(p.user, id, false) {
			continue
		}
		select {
		case p.notices <- data:
		default:
		}
	}
}

// deviceList distinguishes the private management inventory from the user-facing device card.
func (s *Server) deviceList(u *request, admin bool) ([]M, error) {
	rows, e := s.db.Query(`SELECT d.id,d.name,coalesce(nullif(d.address,''),d.id),d.enabled,(? OR p.can_control=1),coalesce(cfg.value,'{}') FROM devices d
 LEFT JOIN settings cfg ON cfg.key='runtime_options_v1:'||d.id LEFT JOIN user_devices p ON p.device_id=d.id AND p.username=?
 WHERE (d.enabled=1 OR ?) AND (? OR p.can_view=1) ORDER BY d.id`, u.Role == "admin", u.Name, admin && u.Role == "admin", u.Role == "admin")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	result := []M{}
	ids := []string{}
	helpers := rtc.Installed(s.cfg, s.root)
	for rows.Next() {
		var d device.Device
		var control bool
		var overrides string
		if e = rows.Scan(&d.ID, &d.Name, &d.Address, &d.Enabled, &control, &overrides); e != nil {
			return nil, e
		}
		public := s.db.PublicID(d.ID)
		id, name := public, notification.Label(d.Name, d.Address, d.ID)
		if admin {
			id = d.ID
			name = d.Name
		}
		st := s.devices.Status(d.ID)
		if !d.Enabled {
			st = device.Status{State: "disabled"}
		}
		item := statusPayload(id, st)
		item["id"] = id
		item["name"] = name
		item["display_name"] = name
		item["enabled"] = d.Enabled
		item["can_view"] = true
		item["can_control"] = control
		item["session"] = nil
		cfg := s.cfg.Encoder(overrides)
		direct := d.Enabled && framebus.VideoEnabled(cfg, d.Address)
		if dir := framebus.Directory(s.cfg, d.Address); d.Enabled && dir != "" {
			item["framebus"] = true
			item["video_source"] = "scrcpy"
			if direct {
				item["video_source"] = "framebus"
				item["framebus_ready"] = framebus.VideoReady(dir)
			}
		}
		if helpers && d.Enabled && !direct && rtc.Enabled(cfg, d.Address) {
			item["rtc_available"] = true
		}
		if admin {
			item["public_id"] = public
			item["address"] = d.Address
			item["real_device_id"] = d.ID
			item["codec"] = st.Codec
			item["video_encoders"] = s.devices.VideoEncoders(d.ID)
			item["adb_detail"] = ""
		}
		ids = append(ids, d.ID)
		result = append(result, item)
	}
	for i, id := range ids {
		if session := s.mirrors.Session(id); session != nil {
			result[i]["session"] = s.snapshot(id, session)
		}
	}
	return result, rows.Err()
}

// listDevices publishes only resources in the current user's inventory.
func (s *Server) listDevices(w http.ResponseWriter, r *http.Request) {
	rows, e := s.deviceList(current(r), strings.HasPrefix(r.URL.Path, "/api/admin/"))
	if e != nil {
		fail(w, 503, "devices unavailable")
		return
	}
	reply(w, 200, M{"devices": rows, "sessions": deviceSessions(rows)})
}

// saveDevice preserves unspecified fields and never turns an update into an accidental creation.
func (s *Server) saveDevice(w http.ResponseWriter, r *http.Request) {
	var p struct {
		ID      string `json:"device_id"`
		Name    string `json:"name"`
		Address string `json:"address"`
		Enabled *bool  `json:"enabled"`
	}
	if !body(w, r, &p) {
		return
	}
	p.Name = strings.TrimSpace(p.Name)
	p.Address = device.NormalizeAddress(strings.TrimSpace(p.Address))
	d := device.Device{ID: strings.TrimSpace(p.ID), Enabled: true}
	create := d.ID == ""
	if create {
		var id [8]byte
		rand.Read(id[:])
		d.ID = "device_" + hex.EncodeToString(id[:])
	} else {
		var e error
		d, e = s.devices.Get(d.ID)
		if e != nil {
			fail(w, 404, "device not found")
			return
		}
	}
	old := d
	if p.Name != "" {
		d.Name = p.Name
	}
	if p.Address != "" {
		d.Address = p.Address
	}
	if d.Name == "" {
		d.Name = d.Address
	}
	if p.Enabled != nil {
		d.Enabled = *p.Enabled
	}
	if !device.Valid(d.Address, d.Name) {
		fail(w, 400, "invalid device name or address")
		return
	}
	tx, e := s.db.Begin()
	if e != nil {
		fail(w, 503, "database unavailable")
		return
	}
	defer tx.Rollback()
	var duplicate int
	if e = tx.QueryRow("SELECT count(*) FROM devices WHERE address=? AND id<>?", d.Address, d.ID).Scan(&duplicate); e != nil {
		fail(w, 503, "device lookup failed")
		return
	}
	if duplicate > 0 {
		fail(w, 409, "device address already exists")
		return
	}
	if create {
		_, e = tx.Exec("INSERT INTO devices(id,name,address,enabled,created_at) VALUES(?,?,?,?,?)", d.ID, d.Name, d.Address, d.Enabled, time.Now().Format("2006-01-02 15:04:05"))
	} else {
		res, err := tx.Exec("UPDATE devices SET name=?,address=?,enabled=? WHERE id=? AND name=? AND address=? AND enabled=?", d.Name, d.Address, d.Enabled, d.ID, old.Name, old.Address, old.Enabled)
		if err != nil {
			fail(w, 503, "device update failed")
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			fail(w, 409, "device has changed")
			return
		}
	}
	if e == nil {
		_, e = tx.Exec("INSERT OR IGNORE INTO user_devices(username,device_id,can_view,can_control) SELECT username,?,1,1 FROM users WHERE role='admin'", d.ID)
	}
	if e == nil && (!d.Enabled || old.Address != d.Address) {
		_, e = tx.Exec("DELETE FROM control_locks WHERE device_id=?", d.ID)
	}
	if e != nil || tx.Commit() != nil {
		fail(w, 503, "device update failed")
		return
	}
	current(r).action = "device_upsert"
	if old.Address != d.Address || !d.Enabled {
		s.retireDevice(d.ID)
		s.devices.Forget(d.ID)
	}
	s.devices.CheckConnect(r.Context(), d.ID)
	items, e := s.deviceList(current(r), true)
	if e != nil {
		fail(w, 503, "devices unavailable")
		return
	}
	reply(w, 200, M{"ok": true, "device_id": d.ID, "devices": items})
}

// removeDevice also retires saved runtime overrides and control grants.
func (s *Server) removeDevice(w http.ResponseWriter, r *http.Request) {
	id, e := s.db.ResolveDevice(chi.URLParam(r, "device_id"))
	if e != nil {
		fail(w, 404, "device not found")
		return
	}
	tx, e := s.db.Begin()
	if e != nil {
		fail(w, 503, "database unavailable")
		return
	}
	defer tx.Rollback()
	if _, e = tx.Exec("DELETE FROM control_locks WHERE device_id=?", id); e == nil {
		_, e = tx.Exec("DELETE FROM settings WHERE key='runtime_options_v1:'||?", id)
	}
	if e == nil {
		_, e = tx.Exec("DELETE FROM devices WHERE id=?", id)
	}
	if e != nil || tx.Commit() != nil {
		fail(w, 503, "device removal failed")
		return
	}
	s.retireDevice(id)
	s.devices.Forget(id)
	current(r).action = "device_delete"
	items, e := s.deviceList(current(r), true)
	if e != nil {
		fail(w, 503, "devices unavailable")
		return
	}
	reply(w, 200, M{"ok": true, "devices": items})
}

// adbStatus performs forced probes only for explicitly selected devices.
func (s *Server) adbStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		statuses := M{}
		for id, v := range s.devices.Snapshot() {
			statuses[id] = statusPayload(id, v)
		}
		reply(w, 200, M{"devices": statuses})
		return
	}
	id, e := s.db.ResolveDevice(chi.URLParam(r, "device_id"))
	if e != nil {
		fail(w, 404, "device not found")
		return
	}
	st := s.devices.CheckConnect(r.Context(), id)
	current(r).action = "device_adb_reconnect"
	if strings.HasSuffix(r.URL.Path, "/test") {
		current(r).action = "device_adb_test"
	}
	reply(w, 200, statusPayload(id, st))
}

// metrics keeps older dashboards compatible without sampling Android hardware.
func (s *Server) metrics(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if u.Role != "admin" {
		fail(w, 403, "admin required")
		return
	}
	if _, e := s.devices.Get(chi.URLParam(r, "device_id")); e != nil {
		fail(w, 404, "device not found")
		return
	}
	latest, e := s.guard.Session(u.sid)
	if e != nil || latest.Role != "admin" || latest.MustChange {
		fail(w, 403, "admin required")
		return
	}
	reply(w, 200, M{"status": "unavailable", "reason": "device_metrics_removed", "cached": false, "sampled_at": nil})
}

// setPermission turns an explicit manual grant into the source of truth and removes stale control leases.
func (s *Server) setPermission(w http.ResponseWriter, r *http.Request) {
	var p struct {
		User    string `json:"username"`
		ID      string `json:"device_id"`
		View    *bool  `json:"can_view"`
		Control bool   `json:"can_control"`
		Enabled *bool  `json:"enabled"`
	}
	if !body(w, r, &p) {
		return
	}
	id, e := s.db.ResolveDevice(p.ID)
	if e != nil {
		fail(w, 404, "device not found")
		return
	}
	grant := (p.View == nil || *p.View) && (p.Enabled == nil || *p.Enabled)
	tx, e := s.db.Begin()
	if e != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	defer tx.Rollback()
	var role string
	if tx.QueryRow("SELECT role FROM users WHERE username=?", p.User).Scan(&role) != nil {
		fail(w, 400, "invalid username")
		return
	}
	if grant {
		_, e = tx.Exec(`INSERT INTO user_devices(username,device_id,can_view,can_control,source) VALUES(?,?,1,?,'manual') ON CONFLICT(username,device_id)
 DO UPDATE SET can_view=1,can_control=excluded.can_control,source='manual'`, p.User, id, p.Control)
	} else {
		_, e = tx.Exec("DELETE FROM user_devices WHERE device_id=? AND username=?", id, p.User)
	}
	if e == nil && role != "admin" && (!grant || !p.Control) {
		_, e = tx.Exec("DELETE FROM control_locks WHERE device_id=? AND username=?", id, p.User)
	}
	if e != nil || tx.Commit() != nil {
		fail(w, 503, "permission update failed")
		return
	}
	if role != "admin" && (!grant || !p.Control) {
		if !grant {
		}
		s.live.revokeMedia(id, p.User, grant)
	}
	current(r).action = "permission_set"
	s.permissions(w, r)
}
