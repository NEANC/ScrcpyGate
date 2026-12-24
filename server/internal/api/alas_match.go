package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// emulatorSerial recognizes all three shipped ALAS schemas before considering a unique custom emulator section.
func emulatorSerial(doc M) string {
	if data, ok := doc["data"].(M); ok {
		doc = data
	}
	serial := func(raw any) string {
		block, _ := raw.(M)
		s, _ := block["Serial"].(string)
		return strings.TrimSpace(s)
	}
	for _, keys := range [][2]string{{"Alas", "Emulator"}, {"Fpy", "FpyEmulator"}, {"Maa", "MaaEmulator"}} {
		node, _ := doc[keys[0]].(M)
		if s := serial(node[keys[1]]); s != "" {
			return s
		}
	}
	found := ""
	for _, group := range doc {
		node, _ := group.(M)
		for key, item := range node {
			if strings.HasSuffix(strings.ToLower(key), "emulator") {
				if s := serial(item); s != "" {
					if found != "" && found != s {
						return ""
					}
					found = s
				}
			}
		}
	}
	return found
}

// adbEndpoint requires an explicit port and never matches loopback, wildcard or USB serials.
func adbEndpoint(raw string) (string, string) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.EqualFold(raw, "auto") {
		return "", "no_address"
	}
	i := strings.LastIndexByte(raw, ':')
	if i <= 0 {
		return raw, "not_network_address"
	}
	port := raw[i+1:]
	n, e := strconv.ParseUint(port, 10, 16)
	host := strings.ToLower(strings.Trim(strings.TrimSpace(raw[:i]), "[]"))
	if e != nil || n == 0 || host == "" || strings.ContainsAny(host, "/ \t\r\n") {
		return raw, "not_network_address"
	}
	endpoint := host + ":" + port
	ip, _ := netip.ParseAddr(host)
	if host == "localhost" || host == "*" || strings.HasPrefix(host, "127.") || ip.IsUnspecified() || ip.IsLoopback() {
		return endpoint, "loopback"
	}
	return endpoint, ""
}

// alasMatches uses one matching rule for the suggestions and the current administrator's missing grants.
func (s *Server) alasMatches(w http.ResponseWriter, r *http.Request) {
	save := r.Method == "POST"
	u := current(r)
	out := M{"ok": false, "error": "ALAS_RUNTIME_NOT_CONFIGURED"}
	matches, created, skipped := []M{}, []M{}, []M{}
	if save {
		out["created"], out["skipped"] = created, skipped
		u.action = "alas_auto_bind"
	} else {
		out["matches"] = matches
	}
	v, e := s.runtimeSettings()
	if e != nil || !v.enabled || v.token == "" {
		reply(w, 200, out)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	names, ok := v.client.Catalog(ctx)
	if !ok || len(names) == 0 {
		out["error"] = "ALAS_RUNTIME_CATALOG_EMPTY"
		reply(w, 200, out)
		return
	}
	rows, e := storage.Rows(s.db, "SELECT id,name,coalesce(nullif(address,''),id) address FROM devices")
	if e != nil {
		fail(w, 503, "devices unavailable")
		return
	}
	byEndpoint := map[string][]M{}
	count := 0
	for _, d := range rows {
		if addr, reason := adbEndpoint(d["address"].(string)); reason == "" {
			byEndpoint[addr] = append(byEndpoint[addr], d)
			count++
		}
	}
	bound, e := s.assignments(u, "")
	if e != nil {
		fail(w, 503, "bindings unavailable")
		return
	}
	linked := map[string]string{}
	for _, a := range bound {
		linked[strings.ToLower(a.Name)] = a.Device
	}
	truncated := false
	for _, name := range names {
		data, code := v.client.Do(ctx, "config", name, "", nil)
		addr, state := adbEndpoint(emulatorSerial(data))
		item := M{"config_name": name, "address": addr}
		candidates := byEndpoint[addr]
		switch {
		case code != 200 || data == nil:
			state = "runtime_error"
			truncated = true
			item["detail"] = "ALAS unavailable"
		case state != "":
		case len(candidates) == 0:
			state = "no_device"
		case len(candidates) > 1:
			state = "ambiguous"
			item["devices"] = len(candidates)
		default:
			state = "matched"
			item["device_id"] = s.db.PublicID(candidates[0]["id"].(string))
			item["device_name"] = candidates[0]["name"]
		}
		if !save {
			item["state"] = state
			matches = append(matches, item)
		} else {
			if id, exists := linked[strings.ToLower(name)]; exists {
				state = "already_bound"
				item["device_id"] = id
			} else if state == "matched" {
				d := candidates[0]
				id := d["id"].(string)
				currentRuntime, err := s.runtimeSettings()
				if err != nil || currentRuntime.activeClient() != v.client || !s.sessionValid(u) {
					fail(w, 409, "runtime or login changed")
					return
				}
				code, errMsg := s.saveGrant(grant{User: u.Name, Device: &id, Name: name, Run: true, Edit: true, automatic: d["address"].(string)})
				if code == 200 {
					created = append(created, item)
					continue
				}
				if code == 503 {
					fail(w, 503, "bindings unavailable")
					return
				}
				state = "device_conflict"
				if errMsg == "already_bound" {
					state = "already_bound"
				}
			}
			item["reason"] = state
			skipped = append(skipped, item)
		}
		if truncated {
			break
		}
	}
	out = M{"ok": true, "configs": len(names), "devices": count}
	if save {
		out["admin"], out["created"], out["skipped"] = u.Name, created, skipped
	} else {
		out["matches"], out["truncated"] = matches, truncated
	}
	reply(w, 200, out)
}

// configFields forwards only the scoped field contract to runtimes that support revision-checked task edits.
func (s *Server) configFields(w http.ResponseWriter, r *http.Request) {
	q, e := url.ParseQuery(r.URL.RawQuery)
	name := alas.Name(q.Get("config"))
	if e != nil || len(q) != 2 || len(q["config"]) != 1 || len(q["device_id"]) != 1 || name == "" || q.Get("device_id") == "" {
		fail(w, 400, "select device and configuration")
		return
	}
	u := current(r)
	id, e := s.db.ResolveDevice(q.Get("device_id"))
	if e != nil {
		fail(w, 404, "device not found")
		return
	}
	write := r.Method != "GET"
	validate := r.Method == "POST"
	op := "config-fields"
	var data M
	if write {
		if !body(w, r, &data) {
			return
		}
		_, changes := data["changes"].(M)
		_, revision := data["revision"].(string)
		if !changes || !revision || len(data) != 2 {
			fail(w, 400, "invalid edit")
			return
		}
		if validate {
			op += "/validate"
		}
	}
	v, e := s.runtimeSettings()
	if e != nil {
		fail(w, 502, "ALAS unavailable")
		return
	}
	a, ok := s.chooseBinding(u, id, name)
	allowed := func() bool {
		active, err := s.runtimeSettings()
		latest, found := s.chooseBinding(u, id, name)
		return err == nil && active.activeClient() == v.activeClient() && found && latest == a && s.sessionValid(u) && s.canDevice(u.Name, id, false)
	}
	if !ok || !u.Active() || write && !a.Edit || !allowed() {
		fail(w, 403, "configuration denied")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	var payload any
	if write {
		payload = data
	}
	doc, status := v.activeClient().Authorized(ctx, op, a.Name, "", payload, allowed)
	switch status {
	case 409:
		fail(w, 409, "configuration changed or running")
		return
	case 413:
		fail(w, 413, "edit too large")
		return
	case 403:
		fail(w, 403, "configuration denied")
		return
	case 400:
		if write {
			fail(w, 400, "invalid edit")
			return
		}
	}
	rev, valid := doc["revision"].(string)
	if status != 200 || !valid || doc["ok"] != true || doc["config"] != a.Name {
		fail(w, 502, "ALAS field API unavailable")
		return
	}
	if !allowed() {
		fail(w, 403, "configuration denied")
		return
	}
	out := M{"config": a.Name, "revision": rev, "can_edit": a.Edit}
	if validate {
		if doc["valid"] != true || rev != data["revision"] {
			fail(w, 502, "validation unavailable")
			return
		}
		out["valid"] = true
	} else if write {
		u.action = "alas_fields_update"
	} else {
		fields, _ := doc["fields"].([]any)
		if len(fields) == 0 {
			fail(w, 502, "no fields")
			return
		}
		out["fields"], out["status"] = fields, doc["status"]
	}
	reply(w, 200, out)
}

// checkRuntimeHealth keeps a failed catalog from erasing the previous running baseline.
func (s *Server) checkRuntimeHealth(ctx context.Context, v runtimeSettings, previous map[string]string) map[string]string {
	names, ok := v.activeClient().Catalog(ctx)
	if !ok {
		return previous
	}
	states := map[string]string{}
	for _, name := range names {
		if ctx.Err() != nil {
			return previous
		}
		st := v.runtimeStatus(ctx, name)
		state, _ := st["status"].(string)
		state = strings.ToLower(state)
		states[name] = state
		switch state {
		case "idle", "unknown", "stopped":
			if previous[name] != "running" {
				continue
			}
		case "error", "crashed", "failed", "startup_failed", "disconnected", "unreachable":
		default:
			continue
		}
		allowed := func() bool {
			active, e := s.runtimeSettings()
			if e != nil || !active.enabled || v.client != active.client || ctx.Err() != nil {
				return false
			}
			var permit bool
			e = s.db.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM user_alas_configs WHERE config_key=?) OR EXISTS(
    SELECT 1 FROM user_alas_configs b JOIN users u USING(username) WHERE b.config_key=? AND u.enabled=1
    AND (u.expires_at IS NULL OR u.expires_at>unixepoch()) AND u.must_change_password=0 AND (u.role='admin' OR (b.can_run=1 AND EXISTS(
    SELECT 1 FROM user_devices g JOIN devices d ON d.id=g.device_id WHERE g.username=u.username AND g.device_id=b.device_id AND g.can_view=1 AND d.enabled=1))))`, strings.ToLower(name), strings.ToLower(name)).Scan(&permit)
			return e == nil && permit
		}
		if allowed() && v.control(ctx, "restart", name, allowed)["ok"] == true {
			s.guardEvent("system", name, "alas_health_restart")
		}
	}
	return states
}

// monitorHealth runs independently so a slow remote cannot block expiry or exit handling.
func (s *Server) monitorHealth(ctx context.Context) {
	if !s.cfg.Bool("ALAS_HEALTH_CHECK_ENABLED", true) {
		return
	}
	delay := time.Duration(max(0, min(3600, s.cfg.Int("ALAS_HEALTH_CHECK_STARTUP_DELAY_SECONDS", 60)))) * time.Second
	interval := time.Duration(max(300, min(604800, s.cfg.Int("ALAS_HEALTH_CHECK_INTERVAL_SECONDS", 86400)))) * time.Second
	timer := time.NewTimer(delay)
	defer timer.Stop()
	var last alas.Client
	var previous map[string]string
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			v, e := s.runtimeSettings()
			if e != nil || !v.enabled || v.client != last {
				previous = nil
			}
			if e == nil && v.enabled && v.token != "" {
				last = v.client
				previous = s.checkRuntimeHealth(ctx, v, previous)
			}
			timer.Reset(interval)
		}
	}
}
