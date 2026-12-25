package api

import (
	"context"
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/go-chi/chi/v5"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

// adminReports groups private read models behind the existing administrator middleware.
func (s *Server) adminReports(r chi.Router) {
	r.Get("/api/admin/runtime-logs", s.runtimeLogs)
	r.Get("/api/admin/logs/storage", s.logStorage)
	r.Post("/api/admin/logs/cleanup", s.logStorage)
	r.Post("/api/admin/logs/export-full", s.exportLogs)
	for _, path := range []string{"overview", "overview/alas", "dashboard/snapshot"} {
		r.Get("/api/admin/"+path, s.dashboard)
	}
	for _, path := range []string{"logs", "logs/facets", "logs/{event_id}", "alerts"} {
		r.Get("/api/admin/"+path, s.auditRequest)
	}
	for _, path := range []string{"logs/integrity-check", "logs/export", "alerts/{event_id}/resolve"} {
		r.Post("/api/admin/"+path, s.auditRequest)
	}
}

// overviewAlas keeps the initial dashboard independent of remote availability.
func (s *Server) overviewAlas(ctx context.Context, probe bool) (M, error) {
	v, err := s.runtimeSettings()
	if err != nil {
		v.keyFailed = true
	}
	bound, e := s.boundConfigs()
	if e != nil {
		return nil, e
	}
	bindings, e := s.assignments(nil, "")
	if e != nil {
		return nil, e
	}
	owners := map[string]assignment{}
	for i, a := range bindings {
		if a.Device != "" && !strings.HasPrefix(a.Device, "dev_") {
			a.Device = s.db.PublicID(a.Device)
			bindings[i] = a
		}
		owners[a.Name] = a
	}
	configured := v.enabled && v.token != "" && !v.keyFailed
	state := "disabled"
	message := ""
	selected := ""
	if len(bound) > 0 {
		selected = bound[0]
	}
	names := slices.Clone(bound)
	remote := []string{}
	statuses := []M{}
	if configured {
		state = "unknown"
	} else if v.enabled {
		state = "error"
		message = "ALAS unavailable"
	}
	if probe && configured {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		var ok bool
		remote, ok = v.client.Catalog(ctx)
		if !ok {
			message = "ALAS unavailable"
			state = "unreachable"
		} else {
			state = "stopped"
		}
		for _, n := range remote {
			if !slices.Contains(names, n) {
				names = append(names, n)
			}
		}
		statuses = s.configStatuses(ctx, v, nil, names)
	} else if !configured {
		for _, name := range names {
			statuses = append(statuses, M{"config": name, "status": state, "task": "", "ok": !v.enabled, "error": message})
		}
	}
	running, failed := 0, 0
	task := ""
	for _, st := range statuses {
		n, _ := st["config"].(string)
		owner := owners[n]
		st["username"], st["device_id"] = owner.User, owner.Device
		if st["status"] == "running" {
			running++
			selected = n
			task, _ = st["task"].(string)
		}
		if st["ok"] != true {
			failed++
		}
	}
	if running > 0 {
		state = "running"
	}
	if configured && failed > 0 {
		state = "partial_error"
		if failed == len(statuses) {
			state = "unreachable"
		}
	}
	return M{"ok": !v.enabled || configured && failed == 0 && message == "", "settings": v.public(), "enabled": v.enabled, "token_set": v.token != "" || v.keyFailed, "configured": configured, "status": state, "task": task, "config": selected, "configs": names, "bound_configs": bound, "runtime_configs": remote, "config_statuses": statuses, "config_count": len(names), "running_count": running, "error": message, "catalog_error": message, "bindings": bindings}, nil
}

// auditRows decodes metadata without exposing any raw serialized field.
func auditRows(rows []M) []M {
	for _, r := range rows {
		raw, _ := r["metadata_json"].(string)
		var m any
		if json.Unmarshal([]byte(raw), &m) != nil {
			m = M{"_invalid": true}
		} else if _, ok := m.(M); !ok {
			m = M{"value": m}
		}
		r["metadata"] = m
		delete(r, "metadata_json")
		if _, ok := r["handled_at"]; ok {
			r["handled"] = r["handled_at"] != nil
			r["dashboard_visible"] = r["dashboard_visible"] == int64(1)
			if r["summary"] == "" {
				r["summary"] = r["detail"]
			}
		}
	}
	return rows
}

// alertPage includes durable unresolved events independently of the filtered audit page.
func (s *Server) alertPage(limit int, handled bool) (M, error) {
	rows, e := storage.Rows(s.db, "SELECT * FROM audit_alerts WHERE dashboard_visible=1 AND (? OR handled_at IS NULL) ORDER BY ts DESC,audit_id DESC LIMIT ?", handled, limit)
	if e != nil {
		return nil, e
	}
	var pending, total int
	e = s.db.QueryRow("SELECT count(*) FILTER (WHERE handled_at IS NULL),count(*) FROM audit_alerts WHERE dashboard_visible=1").Scan(&pending, &total)
	return M{"items": auditRows(rows), "alerts": rows, "pending_count": pending, "total": total}, e
}

// attention derives transient problems from current state instead of writing new alerts on each poll.
func attention(users, devices []M, alas M) []M {
	items := []M{}
	for _, u := range users {
		state := u["expiration_state"]
		if state != "expired" && state != "expiring" {
			continue
		}
		severity := "warning"
		if state == "expired" {
			severity = "error"
		}
		seconds, _ := u["remaining_seconds"].(int64)
		items = append(items, M{"kind": "account_" + state.(string), "severity": severity, "target": u["username"], "days": (seconds + 86399) / 86400, "href": "/users"})
	}
	for _, d := range devices {
		if d["enabled"] != true {
			continue
		}
		switch d["adb_state"] {
		case "offline", "unauthorized", "not_found", "connection_refused", "network_unreachable", "disconnected", "missing", "unreachable", "error", "failed", "check-fail", "check_fail":
			items = append(items, M{"kind": "device_offline", "severity": "warning", "target": d["name"], "device_id": d["id"], "href": "/devices"})
		}
	}
	if alas["ok"] == false {
		items = append(items, M{"kind": "alas_error", "severity": "warning", "target": "", "href": "/alas"})
	}
	return items
}

// dashboard builds the private overview from the same inventory and account projections as the editors.
func (s *Server) dashboard(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	only := strings.HasSuffix(r.URL.Path, "/alas")
	probe, _ := strconv.ParseBool(r.URL.Query().Get("runtime"))
	alas, e := s.overviewAlas(r.Context(), probe || only)
	if e != nil {
		fail(w, 503, "overview unavailable")
		return
	}
	if only {
		reply(w, 200, alas)
		return
	}
	u := current(r)
	devices, e := s.deviceList(u, true)
	if e != nil {
		fail(w, 503, "devices unavailable")
		return
	}
	users, e := s.adminUsers()
	if e != nil {
		fail(w, 503, "users unavailable")
		return
	}
	viewers := s.viewers(devices)
	for _, v := range viewers {
		v["controller"] = v["has_control"]
	}
	alerts, e := s.alertPage(20, false)
	if e != nil {
		fail(w, 503, "alerts unavailable")
		return
	}
	activities, e := storage.Rows(s.db, `SELECT event_id,ts,username,actor_role,action,action AS action_code,target_type,target_id,outcome,outcome AS result,reason,severity,severity AS level,request_id,source_ip,detail,detail AS summary,metadata_json FROM audit_log WHERE action NOT IN ('authentication','admin_access','http_boundary','csrf_validation') AND NOT (action='alas_embed_ws_denied' AND reason='filtered') AND NOT (action='http_operation' AND reason IN ('http_404','http_405')) ORDER BY id DESC LIMIT 12`)
	if e != nil {
		fail(w, 503, "audit unavailable")
		return
	}
	items := alerts["items"].([]M)
	for _, row := range items {
		row["alert_id"], row["alertId"], row["alertType"], row["logUrl"] = row["event_id"], row["event_id"], row["alert_type"], row["log_url"]
		row["handledAt"], row["handledBy"] = row["handled_at"], row["handled_by"]
		row["action_code"], row["level"], row["result"] = row["action"], row["severity"], row["outcome"]
	}
	for _, row := range slices.Concat(activities, items) {
		row["action_label"], row["device_id"], row["device_name"] = row["action"], "", ""
		if row["action"] == "http_operation" {
			row["action_label"] = "HTTP 请求失败"
		}
		for _, d := range devices {
			if row["target_id"] == d["real_device_id"] || row["target_id"] == d["public_id"] {
				row["device_id"], row["device_name"] = d["public_id"], d["name"]
				break
			}
		}
	}
	reply(w, 200, M{"user": u.Public(), "devices": devices, "sessions": deviceSessions(devices), "active_sessions": viewers, "users": users, "alas": alas, "alerts": alerts, "attention": attention(users, devices, alas), "recent_activities": auditRows(activities), "logging_health": s.logs.health(), "updated_at": time.Now().Unix()})
}
