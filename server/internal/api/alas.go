package api

import (
	"context"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type alasSettingsSnapshot struct {
	client                       alas.Client
	base, password, sealed, name string
	enabled, visible, keyFailed  bool
	hiddenTasks, hiddenWebUI     []string
}

// alasSettingsSnapshot reads the endpoint and encrypted credential from one SQLite snapshot.
func (s *Server) alasSettingsSnapshot() (alasSettingsSnapshot, error) {
	var v alasSettingsSnapshot
	rows, e := s.db.Query(`SELECT key,value FROM settings WHERE key IN ('alas_enabled','alas_base_url','alas_password','alas_current_config','workbench_alas_visible','alas_hidden_tasks','alas_hidden_webui_menus')`)
	if e != nil {
		return v, e
	}
	defer rows.Close()
	m := map[string]string{}
	for rows.Next() {
		var k, value string
		if e = rows.Scan(&k, &value); e != nil {
			return v, e
		}
		m[k] = value
	}
	if e = rows.Err(); e != nil {
		return v, e
	}
	yes := func(value string) bool {
		return slices.Contains([]string{"true", "1", "yes", "on"}, strings.ToLower(value))
	}
	v.enabled = yes(m["alas_enabled"])
	v.hiddenTasks = strings.Fields(m["alas_hidden_tasks"])
	v.hiddenWebUI = strings.Fields(m["alas_hidden_webui_menus"])
	v.visible = m["workbench_alas_visible"] == "" || yes(m["workbench_alas_visible"])
	v.name = alas.Name(m["alas_current_config"])
	if v.name == "" {
		v.name = "alas"
	}
	v.base = m["alas_base_url"]
	if v.base == "" {
		v.base = alas.DefaultURL
	}
	if raw := m["alas_password"]; raw != "" {
		v.sealed = raw
		v.password, e = s.db.Unseal("a1:", raw)
		v.keyFailed = e != nil
		e = nil
	}
	if v.enabled && !v.keyFailed {
		v.client, e = alas.NewClient(v.base, v.password)
	}
	return v, e
}

// activeClient prevents a disabled endpoint from receiving control traffic.
func (v alasSettingsSnapshot) activeClient() alas.Client {
	if !v.enabled || v.keyFailed {
		return alas.Client{}
	}
	return v.client
}

// public omits both cleartext and encrypted credentials.
func (v alasSettingsSnapshot) public() M {
	return M{
		"enabled": v.enabled, "base_url": v.base, "password_set": v.password != "" || v.keyFailed,
		"workbench_alas_visible": v.visible, "hidden_tasks": v.hiddenTasks, "hidden_webui_menus": v.hiddenWebUI,
	}
}

// connectionState keeps upstream errors and credentials out of browser responses.
func connectionState(client alas.Client, err error) string {
	switch {
	case err == nil:
		return "connected"
	case errors.Is(err, alas.ErrPassword):
		if !client.HasPassword() {
			return "password_required"
		}
		return "password_invalid"
	case errors.Is(err, alas.ErrProtocol):
		return "protocol_error"
	default:
		return "unreachable"
	}
}

// probe checks one native WebSocket origin without returning its credentials.
func probe(ctx context.Context, client alas.Client) M {
	_, err := client.Discover(ctx)
	return M{"ok": err == nil, "state": connectionState(client, err), "base_url": client.Base}
}

// alasCheck only reuses a stored password on the identical normalized endpoint.
func (s *Server) alasCheck(w http.ResponseWriter, r *http.Request) {
	var p struct {
		Base     string  `json:"base_url"`
		Password *string `json:"password"`
	}
	if !body(w, r, &p) {
		return
	}
	current(r).action = "alas_connection_check"
	v, e := s.alasSettingsSnapshot()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	if p.Base == "" {
		p.Base = v.base
	}
	c, e := alas.NewClient(p.Base, "")
	if e == nil && p.Password != nil {
		c, e = alas.NewClient(p.Base, *p.Password)
	} else if e == nil && c.Base == v.base {
		if v.keyFailed {
			fail(w, 503, "ALAS password unavailable")
			return
		}
		c, e = alas.NewClient(p.Base, v.password)
	}
	if e != nil {
		reply(w, 200, M{"ok": false, "state": "invalid_url"})
		return
	}
	reply(w, 200, probe(r.Context(), c))
}

var menuID = regexp.MustCompile(`^[A-Za-z0-9_]{1,128}$`)

// menuSetting accepts only native menu IDs, never labels or arbitrary CSS selectors.
func menuSetting(raw any) (string, bool) {
	items, ok := raw.([]any)
	if !ok || len(items) > 512 {
		return "", false
	}
	ids := make([]string, 0, len(items))
	for _, item := range items {
		id, ok := item.(string)
		if !ok || !menuID.MatchString(id) || id == "HomePage" || id == "Overview" {
			return "", false
		}
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return strings.Join(ids, " "), true
}

// alasMenu discovers menu IDs only when the administrator opens the visibility editor.
func (s *Server) alasMenu(w http.ResponseWriter, r *http.Request) {
	name := alas.Name(r.URL.Query().Get("config"))
	if name == "" {
		fail(w, 400, "select a configuration")
		return
	}
	v, err := s.alasSettingsSnapshot()
	if err != nil || v.activeClient().Base == "" {
		fail(w, 503, "ALAS unavailable")
		return
	}
	items, userTasks, err := v.client.Menu(r.Context(), name)
	if err != nil {
		fail(w, 502, connectionState(v.client, err))
		return
	}
	reply(w, 200, M{"items": items, "user_tasks": userTasks})
}

// updateAlas validates connection changes before saving and reports whether a full overview should follow.
func (s *Server) updateAlas(w http.ResponseWriter, r *http.Request) bool {
	var p struct {
		Enabled  *bool   `json:"enabled"`
		Tasks    []any   `json:"hidden_tasks"`
		WebUI    []any   `json:"hidden_webui_menus"`
		URL      *string `json:"base_url"`
		Visible  *bool   `json:"workbench_alas_visible"`
		Password *string `json:"password"`
		Clear    bool    `json:"clear_password"`
		Current  *string `json:"current_config"`
	}
	if !body(w, r, &p) {
		return false
	}
	s.alasWrite.Lock()
	defer s.alasWrite.Unlock()
	v, e := s.alasSettingsSnapshot()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return false
	}
	current(r).action = "alas_settings"
	changes := map[string]string{}
	for k, items := range map[string][]any{"alas_hidden_tasks": p.Tasks, "alas_hidden_webui_menus": p.WebUI} {
		if items != nil {
			value, ok := menuSetting(items)
			if !ok {
				fail(w, 400, "invalid ALAS menu")
				return false
			}
			changes[k] = value
		}
	}
	if p.Visible != nil {
		changes["workbench_alas_visible"] = strconv.FormatBool(*p.Visible)
	}
	if p.Current != nil {
		n := alas.Name(*p.Current)
		if n == "" {
			fail(w, 400, "Invalid ALAS name")
			return false
		}
		changes["alas_current_config"] = n
	}
	enabled := v.enabled
	if p.Enabled != nil {
		enabled = *p.Enabled
		changes["alas_enabled"] = strconv.FormatBool(enabled)
	}
	base := v.base
	if p.URL != nil {
		base = *p.URL
	}
	if p.Clear {
		empty := ""
		p.Password = &empty
	}
	password := v.password
	if p.Password != nil {
		password = *p.Password
	}
	c, e := alas.NewClient(base, password)
	if e != nil {
		fail(w, 400, "Invalid ALAS URL or password")
		return false
	}
	if c.Base != v.base || !enabled && v.enabled {
		s.relayMu.Lock()
		defer s.relayMu.Unlock()
		var managed bool
		if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM settings WHERE key GLOB 'alas_relay:*' OR key=? AND value<>'')", relayURL).Scan(&managed); err != nil || managed {
			fail(w, 409, "Disable ALAS relay and finish restoring configurations first")
			return false
		}
	}
	if p.Password == nil && (v.keyFailed && (enabled || p.URL != nil) || c.Base != v.base && password != "") {
		fail(w, 400, "Enter the WebUI password for the new address")
		return false
	}
	if enabled && (!v.enabled || p.Password != nil || c.Base != v.base) {
		if result := probe(r.Context(), c); result["ok"] != true {
			fail(w, 400, result["state"].(string))
			return false
		}
	}
	if p.URL != nil {
		changes["alas_base_url"] = c.Base
	}
	if p.Password != nil {
		sealed := ""
		if password != "" {
			sealed, e = s.db.Seal("a1:", password)
			if e != nil {
				fail(w, 503, "ALAS password unavailable")
				return false
			}
		}
		changes["alas_password"] = sealed
	}
	if s.db.Save(changes) != nil {
		fail(w, 503, "ALAS unavailable")
		return false
	}
	if (p.Tasks != nil || p.WebUI != nil) && p.Enabled == nil && p.URL == nil && p.Password == nil && p.Current == nil && p.Visible == nil {
		// Menu edits are local. Do not invalidate running instances or reconnect to the WebUI.
		if p.Tasks != nil {
			v.hiddenTasks = strings.Fields(changes["alas_hidden_tasks"])
		}
		if p.WebUI != nil {
			v.hiddenWebUI = strings.Fields(changes["alas_hidden_webui_menus"])
		}
		reply(w, 200, M{"ok": true, "settings": v.public()})
		return false
	}
	return true
}

// Status cards have one owner slot. Prefer a device-scoped grant, then a
// device-only mapping, and never attribute a mapping to an unrelated account.
func annotateConfigStatuses(statuses []M, bindings []assignment) []M {
	owners := map[string]assignment{}
	for _, a := range bindings {
		key := strings.ToLower(a.Name)
		if previous, ok := owners[key]; ok && previous.Device != "" && (a.DeviceOnly || a.Device == "") {
			continue
		}
		owners[key] = a
	}
	for _, st := range statuses {
		name, _ := st["config"].(string)
		owner := owners[strings.ToLower(name)]
		st["username"], st["device_id"] = owner.User, owner.Device
		if owner.DeviceOnly {
			st["device_only"] = true
		}
	}
	return statuses
}

// boundConfigs returns the persisted names even if a remote instance is offline.
func (s *Server) boundConfigs() ([]string, error) {
	rows, e := s.db.Query("SELECT config_name FROM user_alas_configs UNION SELECT config_name FROM device_alas_configs ORDER BY config_name")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	names := []string{}
	for rows.Next() {
		var n string
		if e = rows.Scan(&n); e != nil {
			return nil, e
		}
		names = append(names, n)
	}
	return names, rows.Err()
}

// alasCatalog merges the observed catalog with the retained local assignments.
func (s *Server) alasCatalog(w http.ResponseWriter, r *http.Request) {
	v, e := s.alasSettingsSnapshot()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	bound, e := s.boundConfigs()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	names, err := v.activeClient().Discover(r.Context())
	all := slices.Clone(bound)
	for _, n := range names {
		if !slices.Contains(all, n) {
			all = append(all, n)
		}
	}
	msg := ""
	if err != nil && v.enabled {
		msg = "ALAS unavailable"
	}
	reply(w, 200, M{"configs": all, "remote_configs": names, "bound_configs": bound, "error": msg})
}

// alasStatus whitelists the fields that can be returned to workbench users.
func (v alasSettingsSnapshot) alasStatus(ctx context.Context, n string) M {
	return v.statusAfterDiscovery(ctx, n, nil)
}

// statusAfterDiscovery reuses a failed catalog check instead of repeating a rejected login.
func (v alasSettingsSnapshot) statusAfterDiscovery(ctx context.Context, n string, err error) M {
	out := M{"ok": true, "configured": v.enabled && !v.keyFailed, "checked_at": time.Now().Unix(), "config": n, "status": "disabled", "task": ""}
	if !v.enabled {
		return out
	}
	var state, task string
	if err == nil {
		state, task, err = v.activeClient().Status(ctx, n)
	}
	if err != nil {
		out["ok"] = false
		out["status"] = "disconnected"
		out["error"] = "ALAS unavailable"
		return out
	}
	out["status"] = state
	out["task"] = task
	return out
}

// alasEditorData loads only assigned devices, avoiding a users × devices permissions grid.
func (s *Server) alasEditorData() (M, error) {
	data, err := s.permissionData()
	if err != nil {
		return nil, err
	}
	rows, err := s.db.Query("SELECT username, device_id FROM user_devices WHERE can_view=1 ORDER BY username,device_id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	visible := map[string][]string{}
	for rows.Next() {
		var name, id string
		if err := rows.Scan(&name, &id); err != nil {
			return nil, err
		}
		visible[name] = append(visible[name], s.db.PublicID(id))
	}
	for _, u := range data["users"].([]M) {
		u["device_ids"] = visible[u["username"].(string)]
	}
	return data, rows.Err()
}

// alasSettings exposes the administrator's selected configuration and connection status.
func (s *Server) alasSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method == "PUT" && !s.updateAlas(w, r) {
		return
	}
	v, e := s.alasSettingsSnapshot()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	// Connection repair must remain available even when discovery or login hangs.
	if r.Method == "GET" && r.URL.Query().Get("settings") == "1" {
		reply(w, 200, M{"settings": s.connectionSettings(v)})
		return
	}
	n := v.name
	if raw := r.URL.Query().Get("config"); raw != "" {
		n = alas.Name(raw)
		if n == "" {
			fail(w, 400, "invalid configuration name")
			return
		}
	}
	if r.Method == "GET" && r.URL.Query().Has("config") {
		s.invalidateAlasStatus(v, n)
		status := s.cachedAlasStatus(r.Context(), v, n)
		if status["status"] == "running" {
			s.armRunningALASGuard(v, n)
		}
		status["guard_enabled"] = s.alasGuardEnabled(v, n)
		reply(w, 200, M{"ok": true, "status": status})
		return
	}
	bound, e := s.boundConfigs()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	if r.Method == "PUT" || r.URL.Query().Get("refresh") == "1" {
		s.clearAlasStatuses()
	}
	names, discoveryErr := v.activeClient().Discover(r.Context())
	// Only the overview can choose a displayed instance when the default is absent.
	if len(names) > 0 && !slices.Contains(names, n) {
		n = names[0]
	}
	var status M
	if discoveryErr != nil {
		status = v.statusAfterDiscovery(r.Context(), n, discoveryErr)
	} else {
		status = s.cachedAlasStatus(r.Context(), v, n)
	}
	if v.enabled && !v.keyFailed {
		status["connection_state"] = connectionState(v.client, discoveryErr)
	}
	status["configs"] = names
	status["remote_configs"] = names
	all, e := s.assignments(nil, "")
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	data, err := s.alasEditorData()
	if err != nil {
		fail(w, 503, "accounts unavailable")
		return
	}
	status["config_statuses"] = []M{}
	if discoveryErr == nil || !v.enabled {
		status["config_statuses"] = annotateConfigStatuses(s.configStatuses(r.Context(), v, status, bound, names), all)
	}
	status["settings"], status["enabled"], status["password_set"], status["bound_configs"] = v.public(), v.enabled, v.password != "" || v.keyFailed, bound
	if status["error"] == nil {
		status["error"] = ""
	}
	data["ok"], data["settings"], data["status"] = true, s.connectionSettings(v), status
	data["bound_configs"], data["assignments"] = bound, all
	data["bindings"] = primaryBindings(data["users"].([]M), all)
	reply(w, 200, data)
}

// connectionSettings exposes the same redacted local settings with or without discovery.
func (s *Server) connectionSettings(v alasSettingsSnapshot) M {
	settings := v.public()
	settings["password_key"] = s.db.CurrentKeyStatus()
	if relay, err := s.relaySettings(); err == nil {
		settings["relay"] = relay
	}
	return settings
}
