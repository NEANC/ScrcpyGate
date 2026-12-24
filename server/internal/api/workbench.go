package api

import (
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"maps"
	"net/http"
	"slices"
	"time"
)

// workbenchMenu merges persisted role-specific choices with the original workbench defaults.
func (s *Server) workbenchMenu(reset bool) M {
	out := maps.Clone(catalog.Workbench)
	var switches, layout M
	if !reset {
		json.Unmarshal([]byte(s.db.Setting("workbench_feature_switches", "{}")), &switches)
		json.Unmarshal([]byte(s.db.Setting("workbench_menu_layout", "{}")), &layout)
	}
	features, menus := M{}, M{}
	for _, role := range []string{"admin", "user"} {
		base := maps.Clone(out["defaults"].(M)[role].(M))
		changes, _ := switches[role].(M)
		for id, value := range changes {
			if flag, ok := value.(bool); ok && base[id] != nil {
				base[id] = flag
			}
		}
		features[role] = base
		menus[role] = out["default_layout"].(M)[role]
		if menu, ok := layout[role].(M); ok {
			if normalized, ok := normalizeMenu(menu); ok {
				menus[role] = normalized
			}
		}
	}
	out["features"] = features
	out["layout"] = menus
	return out
}

// normalizeMenu enforces single placement and restores navigation and the two permanent anchors.
func normalizeMenu(raw M) (M, bool) {
	seen := map[string]bool{}
	menu := M{}
	for _, level := range []string{"level1", "level2"} {
		items, ok := raw[level].([]any)
		if !ok {
			return nil, false
		}
		list := []string{}
		for _, item := range items {
			id, ok := item.(string)
			if !ok || !slices.Contains(catalog.Dock, id) {
				return nil, false
			}
			if seen[id] || level == "level2" && (slices.Contains(catalog.Anchors, id) || id == "nav") {
				continue
			}
			seen[id] = true
			list = append(list, id)
		}
		if level == "level1" {
			for _, id := range []string{"nav", "@alas", "rotate"} {
				if !seen[id] {
					list = append(list, id)
					seen[id] = true
				}
			}
		}
		menu[level] = list
	}
	return menu, true
}

// menuUpdates validates a workbench edit or imported layout without partial writes.
func menuUpdates(out, p M) (map[string]string, bool) {
	menus := out["layout"].(M)
	features := out["features"].(M)
	if p != nil {
		changes, _ := p["features"].(M)
		if changes == nil {
			changes = M{}
			for _, role := range []string{"admin", "user"} {
				if p[role] != nil {
					changes[role] = p[role]
				}
			}
		}
		layouts, _ := p["layout"].(M)
		if len(changes)+len(layouts) == 0 {
			return nil, false
		}
		for role, value := range changes {
			items, ok := value.(M)
			if !ok || features[role] == nil {
				return nil, false
			}
			for id, raw := range items {
				enabled, ok := raw.(bool)
				if !ok || features[role].(M)[id] == nil {
					return nil, false
				}
				features[role].(M)[id] = enabled
			}
		}
		for role, raw := range layouts {
			menu, _ := raw.(M)
			normalized, ok := normalizeMenu(menu)
			if !ok || features[role] == nil {
				return nil, false
			}
			menus[role] = normalized
			for _, id := range catalog.Dock {
				if !slices.Contains(catalog.Anchors, id) {
					features[role].(M)[id] = slices.Contains(normalized["level1"].([]string), id) || slices.Contains(normalized["level2"].([]string), id)
				}
			}
		}
	}
	persisted := maps.Clone(menus)
	persisted["_known_dock_features"] = catalog.Dock
	raw, _ := json.Marshal(features)
	layout, _ := json.Marshal(persisted)
	return map[string]string{"workbench_feature_switches": string(raw), "workbench_menu_layout": string(layout)}, true
}

// workbenchAdmin stores layout and visibility switches in a single transaction.
func (s *Server) workbenchAdmin(w http.ResponseWriter, r *http.Request) {
	out := s.workbenchMenu(r.Method == "POST")
	if r.Method == "GET" {
		reply(w, 200, out)
		return
	}
	var p M
	if r.Method == "PUT" {
		if !body(w, r, &p) {
			return
		}
		if p == nil {
			fail(w, 400, "invalid settings")
			return
		}
	}
	updates, ok := menuUpdates(out, p)
	if !ok {
		fail(w, 400, "invalid settings")
		return
	}
	if s.db.Save(updates) != nil {
		fail(w, 503, "settings unavailable")
		return
	}
	current(r).action = "workbench_features_update"
	if r.Method == "POST" {
		current(r).action = "workbench_features_reset"
	}
	reply(w, 200, out)
}

// workbench returns one permission-scoped snapshot. An unreachable ALAS endpoint only affects its own status.
func (s *Server) workbench(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	devices, e := s.deviceList(u, false)
	if e != nil {
		fail(w, 503, "devices unavailable")
		return
	}
	q, e := s.loadQuality(u.Name)
	if e != nil {
		fail(w, 503, "quality unavailable")
		return
	}
	selected := ""
	status := M{"ok": false, "configured": false, "status": "not_selected", "config": "", "can_run": false, "can_edit": false, "checked_at": time.Now().Unix()}
	if ref := r.URL.Query().Get("device_id"); ref != "" {
		id, e := s.db.ResolveDevice(ref)
		if e != nil {
			fail(w, 404, "device not found")
			return
		}
		if !s.canDevice(u.Name, id, false) {
			fail(w, 403, "device denied")
			return
		}
		selected = s.db.PublicID(id)
		n := r.URL.Query().Get("config")
		if n != "" && alas.Name(n) == "" {
			fail(w, 400, "invalid config")
			return
		}
		status["status"] = "unbound"
		if a, ok := s.chooseBinding(u, id, alas.Name(n)); ok {
			v, e := s.runtimeSettings()
			if e != nil {
				status["status"] = "disconnected"
			} else {
				status = v.runtimeStatus(r.Context(), a.Name)
			}
			status["can_run"] = a.Run
			status["can_edit"] = a.Edit
		}
	}
	layout := s.workbenchMenu(false)
	adminDevices := []M{}
	all := []assignment{}
	if u.Role == "admin" {
		adminDevices, e = s.deviceList(u, true)
		if e == nil {
			all, e = s.assignments(nil, "")
		}
		if e != nil {
			fail(w, 503, "administration unavailable")
			return
		}
	}
	reply(w, 200, M{"user": u.Public(), "devices": devices, "sessions": deviceSessions(devices), "selected_device_id": selected, "alas": status,
		"workbench_alas_visible": u.Visible && s.db.Setting("workbench_alas_visible", "true") == "true",
		"workbench_features":     layout["features"].(M)[u.Role], "workbench_layout": layout["layout"].(M)[u.Role],
		"admin_devices": adminDevices, "admin_sessions": s.viewers(adminDevices), "alas_assignments": all, "quality": q.payload(false), "updated_at": time.Now().Unix()})
}
