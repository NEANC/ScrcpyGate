package api

import (
	"context"
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

type runtimeSettings struct {
	client                               alas.Client
	base, token, name                    string
	enabled, visible, skipped, keyFailed bool
}

// runtimeSettings reads the endpoint and encrypted credential from one SQLite snapshot.
func (s *Server) runtimeSettings() (runtimeSettings, error) {
	var v runtimeSettings
	rows, e := s.db.Query(`SELECT key,value FROM settings WHERE key IN ('alas_enabled','alas_base_url','alas_token','alas_current_config','workbench_alas_visible','alas_setup_skipped')`)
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
	v.visible = m["workbench_alas_visible"] == "" || yes(m["workbench_alas_visible"])
	v.skipped = yes(m["alas_setup_skipped"])
	v.name = alas.Name(m["alas_current_config"])
	if v.name == "" {
		v.name = "alas"
	}
	v.base = m["alas_base_url"]
	if v.base == "" {
		v.base = alas.DefaultURL
	}
	if raw := m["alas_token"]; raw != "" {
		v.token, e = s.db.Unseal("v1:", raw)
		v.keyFailed = e != nil
	}
	v.client, e = alas.NewClient(v.base, v.token)
	return v, e
}

// activeClient prevents a disabled endpoint from receiving control traffic.
func (v runtimeSettings) activeClient() alas.Client {
	if !v.enabled || v.keyFailed {
		return alas.Client{}
	}
	return v.client
}

// public omits both cleartext and encrypted credentials.
func (v runtimeSettings) public() M {
	return M{"enabled": v.enabled, "base_url": v.base, "token_set": v.token != "" || v.keyFailed, "workbench_alas_visible": v.visible}
}

// probeRuntime keeps a saved token on its exact endpoint. A fresh token is tried only after a challenge.
func probeRuntime(ctx context.Context, candidates []string, savedBase, token string) M {
	result := M{"ok": false, "state": "invalid_url"}
	for _, dest := range candidates {
		secret := ""
		if savedBase == "" || dest == savedBase {
			secret = token
		}
		client, e := alas.NewClient(dest, secret)
		if e != nil {
			break
		}
		result = client.Probe(ctx, dest == savedBase)
		if ctx.Err() != nil || result["state"] != "unreachable" && result["state"] != "http_error" {
			break
		}
	}
	return result
}

// connectRuntime saves only the authenticated candidate, including the port reached by the wizard.
func (s *Server) connectRuntime(ctx context.Context, candidates []string, token string, changes map[string]string) M {
	if token == "" {
		return M{"state": "invalid"}
	}
	result := probeRuntime(ctx, candidates, "", token)
	if result["ok"] != true {
		switch result["state"] {
		case "token_invalid":
			result["state"] = "auth"
		case "invalid_url":
			result["state"] = "invalid"
		}
		return result
	}
	sealed, e := s.db.Seal("v1:", token)
	if e != nil {
		return M{"state": "key_missing"}
	}
	changes["alas_token"] = sealed
	changes["alas_base_url"] = result["base_url"].(string)
	changes["alas_setup_skipped"] = "true"
	if s.db.Save(changes) != nil {
		return M{"state": "unavailable"}
	}
	return result
}

// alasSetup implements the remote setup wizard. No user-supplied command is executed.
func (s *Server) alasSetup(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		v, e := s.runtimeSettings()
		if e != nil {
			fail(w, 503, "ALAS unavailable")
			return
		}
		reply(w, 200, M{"initial": !v.enabled && !v.skipped && v.token == "" && !v.keyFailed && v.base == alas.DefaultURL})
		return
	}
	var p struct {
		Action string `json:"action"`
		URL    string `json:"url"`
		Token  string `json:"token"`
		Ticket string `json:"ticket"`
	}
	if !body(w, r, &p) {
		return
	}
	current(r).action = "alas_setup"
	s.alasWrite.Lock()
	defer s.alasWrite.Unlock()
	switch p.Action {
	case "skip":
		if s.db.Save(map[string]string{"alas_setup_skipped": "true"}) != nil {
			fail(w, 503, "ALAS unavailable")
			return
		}
		reply(w, 200, M{"state": "skipped"})
	case "connect":
		reply(w, 200, s.connectRuntime(r.Context(), alas.Candidates(p.URL), p.Token, map[string]string{"alas_enabled": "true"}))
	case "detect", "install", "start", "link":
		reply(w, 200, localSetup(r.Context(), p.Action, p.Ticket))
	default:
		fail(w, 400, "Unknown setup action")
	}
}

// alasCheck never relays the saved credential to a different address.
func (s *Server) alasCheck(w http.ResponseWriter, r *http.Request) {
	var p struct {
		Base    string `json:"base_url"`
		Runtime string `json:"runtime_url"`
	}
	if !body(w, r, &p) {
		return
	}
	current(r).action = "alas_connection_check"
	v, e := s.runtimeSettings()
	if e != nil || v.keyFailed {
		reply(w, 200, M{"ok": false, "state": "token_error"})
		return
	}
	raw := p.Base
	if raw == "" {
		raw = p.Runtime
	}
	if raw == "" {
		raw = v.base
	}
	reply(w, 200, probeRuntime(r.Context(), alas.Candidates(raw), v.client.Base, v.token))
}

// updateRuntime serializes credential replacement and partial settings changes.
func (s *Server) updateRuntime(w http.ResponseWriter, r *http.Request) bool {
	var p struct {
		Enabled    *bool   `json:"enabled"`
		URL        *string `json:"base_url"`
		Visible    *bool   `json:"workbench_alas_visible"`
		VisibleAlt *bool   `json:"workbenchAlasVisible"`
		Clear      bool    `json:"clear_token"`
		Token      string  `json:"api_token"`
		Name       *string `json:"default_config"`
		Current    *string `json:"current_config"`
	}
	if !body(w, r, &p) {
		return false
	}
	s.alasWrite.Lock()
	defer s.alasWrite.Unlock()
	v, e := s.runtimeSettings()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return false
	}
	changes := map[string]string{}
	if p.Enabled != nil {
		changes["alas_enabled"] = strconv.FormatBool(*p.Enabled)
	}
	if p.Visible == nil {
		p.Visible = p.VisibleAlt
	}
	if p.Visible != nil {
		changes["workbench_alas_visible"] = strconv.FormatBool(*p.Visible)
	}
	if p.Name == nil {
		p.Name = p.Current
	}
	if p.Name != nil {
		n := alas.Name(*p.Name)
		if n == "" {
			fail(w, 400, "invalid configuration name")
			return false
		}
		changes["alas_current_config"] = n
	}
	candidates := []string{v.client.Base}
	dest := v.client.Base
	if p.URL != nil {
		raw := strings.TrimSpace(*p.URL)
		if raw == "" {
			raw = alas.DefaultURL
		}
		candidates = alas.Candidates(raw)
		if len(candidates) == 0 {
			fail(w, 400, "Invalid ALAS URL")
			return false
		}
		dest = candidates[0]
		changes["alas_base_url"] = dest
	}
	current(r).action = "alas_settings"
	switch {
	case p.Clear:
		changes["alas_token"] = ""
	case p.Token != "":
		result := s.connectRuntime(r.Context(), candidates, strings.TrimSpace(p.Token), changes)
		if result["ok"] != true {
			fail(w, 400, "ALAS authentication failed")
			return false
		}
		return true
	case dest != v.client.Base && (v.token != "" || v.keyFailed):
		fail(w, 400, "Enter a token for the new ALAS address")
		return false
	}
	if s.db.Save(changes) != nil {
		fail(w, 503, "ALAS unavailable")
		return false
	}
	return true
}

// boundConfigs returns the persisted names even if a remote instance is offline.
func (s *Server) boundConfigs() ([]string, error) {
	rows, e := s.db.Query("SELECT DISTINCT config_name FROM user_alas_configs ORDER BY config_name")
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
	v, e := s.runtimeSettings()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	bound, e := s.boundConfigs()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	names, ok := v.activeClient().Catalog(r.Context())
	all := slices.Clone(bound)
	for _, n := range names {
		if !slices.Contains(all, n) {
			all = append(all, n)
		}
	}
	msg := ""
	if !ok && v.enabled && v.token != "" {
		msg = "ALAS unavailable"
	}
	reply(w, 200, M{"configs": all, "runtime_configs": names, "bound_configs": bound, "error": msg})
}

// runtimeStatus whitelists the fields that can be returned to workbench users.
func (v runtimeSettings) runtimeStatus(ctx context.Context, n string) M {
	out := M{"ok": true, "configured": v.enabled && v.token != "", "checked_at": time.Now().Unix(), "config": n, "status": "disabled", "task": ""}
	if !v.enabled {
		return out
	}
	data, _ := v.activeClient().Do(ctx, "status", n, "", nil)
	state, _ := data["status"].(string)
	if state == "" {
		out["ok"] = false
		out["status"] = "disconnected"
		out["error"] = "ALAS unavailable"
		return out
	}
	out["status"] = state
	if task, ok := data["task"].(string); ok {
		out["task"] = task
	}
	return out
}

// alasSettings exposes the administrator's selected configuration and connection status.
func (s *Server) alasSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method == "PUT" && !s.updateRuntime(w, r) {
		return
	}
	v, e := s.runtimeSettings()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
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
	bound, e := s.boundConfigs()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	names, _ := v.activeClient().Catalog(r.Context())
	status := v.runtimeStatus(r.Context(), n)
	status["configs"] = names
	status["runtime_configs"] = names
	all, e := s.assignments(nil, "")
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	users, err := s.adminUsers()
	if err != nil {
		fail(w, 503, "accounts unavailable")
		return
	}
	status["config_statuses"] = s.configStatuses(r.Context(), v, status, bound, names)
	status["settings"], status["enabled"], status["token_set"], status["bound_configs"] = v.public(), v.enabled, v.token != "" || v.keyFailed, bound
	if status["error"] == nil {
		status["error"] = ""
	}
	settings := v.public()
	settings["token_key"] = s.db.CurrentKeyStatus()
	reply(w, 200, M{"ok": true, "settings": settings, "status": status, "bound_configs": bound, "assignments": all, "bindings": primaryBindings(users, all)})
}

// alasConfig reads an administrator-selected file and rejects editing a running target.
func (s *Server) alasConfig(w http.ResponseWriter, r *http.Request) {
	v, e := s.runtimeSettings()
	if e != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	n := alas.Name(r.URL.Query().Get("config"))
	target := n
	var data any
	if r.Method == "PUT" {
		var p struct {
			Source string          `json:"source"`
			Target string          `json:"target"`
			Data   json.RawMessage `json:"data"`
		}
		if !body(w, r, &p) {
			return
		}
		if p.Target == "" {
			p.Target = p.Source
		}
		n = alas.Name(p.Source)
		target = alas.Name(p.Target)
		var raw string
		if json.Unmarshal(p.Data, &raw) == nil {
			p.Data = json.RawMessage(raw)
		}
		var obj map[string]json.RawMessage
		if json.Unmarshal(p.Data, &obj) != nil || obj == nil {
			fail(w, 400, "invalid config")
			return
		}
		data = p.Data
		current(r).action = "alas_config_save"
	}
	if n == "" || target == "" {
		fail(w, 400, "invalid configuration name")
		return
	}
	if data != nil && v.runtimeStatus(r.Context(), target)["status"] == "running" {
		reply(w, 200, M{"ok": false, "status_code": 409, "error": "Stop ALAS before saving config"})
		return
	}
	result, code := v.activeClient().Do(r.Context(), "config", n, target, data)
	if result == nil {
		reply(w, 200, M{"ok": false, "status_code": code, "error": "ALAS operation failed"})
		return
	}
	if data == nil {
		value, exists := result["data"]
		if !exists {
			value = result
		}
		reply(w, 200, M{"ok": true, "config": n, "data": value})
		return
	}
	reply(w, 200, M{"ok": true, "config": target, "alas": v.runtimeStatus(r.Context(), target)})
}
