package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"go.yaml.in/yaml/v3"
)

const relayURL = "alas_relay_url"

// relayRecord contains only public state and fingerprints. The previous field and token are sealed separately.
type relayRecord struct {
	Name      string `json:"name"`
	Base      string `json:"base"`
	State     string `json:"state"`
	TokenHash string `json:"token_hash,omitempty"`
	Revision  string `json:"revision,omitempty"`
	bound     bool
}

type relayBackup struct {
	Previous string
	Desired  string
}

// relayPlan merges shared bindings once and retains unbound instances until restoration finishes.
func (s *Server) relayPlan(base string) (map[string]relayRecord, error) {
	records := map[string]relayRecord{}
	if base != "" {
		names, err := s.boundConfigs()
		if err != nil {
			return nil, err
		}
		for _, name := range names {
			records[strings.ToLower(name)] = relayRecord{Name: name, bound: true}
		}
	}
	rows, err := s.db.Query("SELECT value FROM settings WHERE key GLOB 'alas_relay:*'")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var raw string
		var record relayRecord
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &record); err != nil {
			return nil, err
		}
		key := strings.ToLower(record.Name)
		record.bound = records[key].Name != ""
		records[key] = record
	}
	return records, rows.Err()
}

// relaySettings lists current bindings and outstanding restores without exposing credentials.
func (s *Server) relaySettings() (M, error) {
	base := s.db.Setting(relayURL, "")
	origin := base
	if origin == "" {
		origin = s.cfg.String("PUBLIC_BASE_URL", "")
		if s.cfg.Bool("SCRCPYGATE_FULL", false) {
			origin = "http://scrcpygate:5000"
		}
	}
	records, err := s.relayPlan(base)
	if err != nil {
		return nil, err
	}
	items := map[string]M{}
	for key, record := range records {
		state := record.State
		if state == "" {
			state = "pending"
		} else if !record.bound {
			if record.TokenHash == "" {
				continue
			}
			state = "restoring"
		}
		items[key] = M{"name": record.Name, "state": state, "revision": record.Revision}
	}
	return M{"enabled": base != "", "origin": origin, "items": items}, nil
}

// alasRelay accepts only a gateway origin and a revision-specific confirmation for a manual field.
func (s *Server) alasRelay(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPut {
		var p struct {
			Enabled  bool   `json:"enabled"`
			Origin   string `json:"origin"`
			Replace  string `json:"replace"`
			Revision string `json:"revision"`
		}
		if !body(w, r, &p) {
			return
		}
		s.relayMu.Lock()
		defer s.relayMu.Unlock()
		v, err := s.alasSettingsSnapshot()
		if err != nil || p.Enabled && (!v.enabled || v.keyFailed || s.db.CurrentKeyStatus()["valid"] != true) {
			fail(w, 409, "ALAS unavailable")
			return
		}
		origin := ""
		if p.Enabled {
			u, err := url.Parse(strings.TrimSpace(p.Origin))
			if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" && u.Path != "/" || u.Scheme != "https" && u.Scheme != "http" {
				fail(w, 400, "invalid gateway origin")
				return
			}
			origin = u.Scheme + "://" + u.Host
		}
		previous := s.db.Setting(relayURL, "")
		if origin != "" && previous != origin {
			var managed bool
			if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM settings WHERE key GLOB 'alas_relay:*')").Scan(&managed); err != nil || managed {
				fail(w, 409, "Disable ALAS relay and finish restoring configurations first")
				return
			}
		}
		if p.Replace != "" {
			name := alas.Name(p.Replace)
			key := "alas_relay:" + strings.ToLower(name)
			var record relayRecord
			if name == "" || origin == "" || origin != previous || json.Unmarshal([]byte(s.db.Setting(key, "")), &record) != nil ||
				record.State != "manual" || record.Revision == "" || record.Revision != p.Revision {
				fail(w, 409, "refresh ALAS notification settings")
				return
			}
			record.State = "replace"
			raw, _ := json.Marshal(record)
			if s.db.Save(map[string]string{key: string(raw)}) != nil {
				fail(w, 503, "ALAS relay unavailable")
				return
			}
		} else if s.db.Save(map[string]string{relayURL: origin}) != nil {
			fail(w, 503, "ALAS relay unavailable")
			return
		}
		current(r).action = "alas_relay_update"
		s.wakeRelay()
	}
	data, err := s.relaySettings()
	if err != nil {
		fail(w, 503, "ALAS relay unavailable")
		return
	}
	reply(w, 200, data)
}

// wakeRelay coalesces changes while the existing ALAS monitor is busy.
func (s *Server) wakeRelay() {
	select {
	case s.relayWake <- struct{}{}:
	default:
	}
}

// syncRelays reuses the ALAS monitor and avoids opening sessions for settled instances.
func (s *Server) syncRelays(ctx context.Context, v alasSettingsSnapshot) {
	origin := s.db.Setting(relayURL, "")
	records, err := s.relayPlan(origin)
	if err != nil {
		return
	}
	for key, record := range records {
		if ctx.Err() != nil {
			return
		}
		if record.Base != "" && record.Base != v.base {
			continue
		}
		if record.bound && (record.State == "active" || record.State == "manual") {
			continue
		}
		s.relayMu.Lock()
		var fresh relayRecord
		raw := s.db.Setting("alas_relay:"+key, "")
		if raw != "" {
			_ = json.Unmarshal([]byte(raw), &fresh)
		}
		fresh.bound = record.bound
		if (raw == "" && record.State == "" || fresh == record) && origin == s.db.Setting(relayURL, "") {
			record.Base = v.base
			s.syncRelay(ctx, v, record, origin)
		}
		s.relayMu.Unlock()
	}
}

// syncRelay journals the original field before the first callback, allowing recovery after an interrupted write.
func (s *Server) syncRelay(ctx context.Context, v alasSettingsSnapshot, record relayRecord, origin string) {
	desired := record.bound
	name := record.Name
	key := strings.ToLower(name)
	stateKey, backupKey := "alas_relay:"+key, "alas_relay_backup:"+key
	save := func(state string) bool {
		record.State = state
		raw, _ := json.Marshal(record)
		return s.db.Save(map[string]string{stateKey: string(raw)}) == nil
	}
	clear := func() {
		_, _ = s.db.Exec("DELETE FROM settings WHERE key IN (?,?)", stateKey, backupKey)
	}
	if !desired && record.TokenHash == "" {
		clear()
		return
	}
	client := v.activeClient()
	page, err := client.Fields(ctx, name, "Alas", alas.TaskAccess{Admin: true})
	raw, ok := page.Value(pushField).(string)
	if err != nil || !ok {
		save("unavailable")
		return
	}
	current := strings.TrimSpace(raw)
	var backup relayBackup
	if record.TokenHash != "" {
		sealed := s.db.Setting(backupKey, "")
		value, err := s.db.Unseal("r1:", sealed)
		if err != nil || json.Unmarshal([]byte(value), &backup) != nil {
			save("unavailable")
			return
		}
		if current != backup.Desired && current != strings.TrimSpace(backup.Previous) {
			clear()
			return
		}
		if !desired && current == strings.TrimSpace(backup.Previous) {
			clear()
			return
		}
		if desired && current == backup.Desired {
			save("active")
			return
		}
	} else {
		revision := storage.Digest(current)
		if current != "" && current != "provider: null" && (record.State != "replace" || revision != record.Revision) {
			record.Revision = revision
			save("manual")
			return
		}
	}
	if page.Status != "idle" && page.Status != "error" {
		if record.State != "replace" && record.State != "waiting" {
			save("waiting")
		}
		return
	}
	if record.TokenHash == "" {
		token := storage.Token(32)
		config, err := yaml.Marshal(M{"provider": "custom", "url": origin + relayPath, "method": "post", "data": M{"token": token}})
		if err != nil {
			return
		}
		backup = relayBackup{Previous: raw, Desired: strings.TrimSpace(string(config))}
		encoded, _ := json.Marshal(backup)
		sealed, err := s.db.Seal("r1:", string(encoded))
		if err != nil {
			save("unavailable")
			return
		}
		record.TokenHash = storage.Digest(token)
		record.Revision = ""
		record.State = "pending"
		payload, _ := json.Marshal(record)
		if s.db.Save(map[string]string{backupKey: sealed, stateKey: string(payload)}) != nil {
			return
		}
	}
	target, state := backup.Desired, "pending"
	if !desired {
		target, state = backup.Previous, "restoring"
	}
	if record.State != state && !save(state) {
		return
	}
	allowed := func() bool {
		fresh, err := s.alasSettingsSnapshot()
		if err != nil || fresh.activeClient() != client || s.db.Setting(relayURL, "") != origin {
			return false
		}
		var bound bool
		err = s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM user_alas_configs WHERE config_key=? UNION SELECT 1 FROM device_alas_configs WHERE config_key=?)", key, key).Scan(&bound)
		return err == nil && desired == (origin != "" && bound)
	}
	_, err = client.Edit(ctx, name, "Alas", alas.TaskAccess{Admin: true}, page.Revision, pushField, target, allowed)
	if err != nil {
		return
	}
	if desired {
		save("active")
	} else {
		clear()
	}
}
