package api

import (
	"database/sql"
	"encoding/json/v2"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/go-chi/chi/v5"
	"net/http"
	"slices"
	"strings"
	"unicode"
)

var errGrant = errors.New("invalid permissions")

type matrixRow struct {
	ID      string `json:"device_id"`
	Config  string `json:"config_name"`
	View    bool   `json:"can_view"`
	Control bool   `json:"can_control"`
	Run     bool   `json:"can_run"`
	Edit    bool   `json:"can_edit"`
	Grant   bool   `json:"grant_view"`
	Default bool   `json:"is_default"`
	Enabled *bool  `json:"enabled"`
}

// matrixRows normalizes cached camelCase submissions and resolves device references before the write.
func (s *Server) matrixRows(raw any) ([]matrixRow, bool) {
	entries, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	for _, item := range entries {
		if _, ok := item.(M); !ok {
			return nil, false
		}
	}
	data, e := json.Marshal(raw)
	var rows []matrixRow
	if e != nil || json.Unmarshal(data, &rows, json.MatchCaseInsensitiveNames(true)) != nil || rows == nil {
		return nil, false
	}
	for i := range rows {
		if rows[i].ID != "" {
			id, e := s.db.ResolveDevice(rows[i].ID)
			if e != nil {
				return nil, false
			}
			rows[i].ID = id
		}
	}
	return rows, true
}

// replaceGrants preserves ALAS-only view provenance during a full matrix round trip.
func replaceGrants(tx *sql.Tx, user string, devices, configs []matrixRow) (int, int, error) {
	var admin bool
	if e := tx.QueryRow("SELECT role='admin' FROM users WHERE username=?", user).Scan(&admin); e != nil {
		return 0, 0, e
	}
	// Unsubmitted bindings stay in place. The old source of a retained device must survive an upsert.
	keep := []string{}
	if !admin {
		for _, d := range devices {
			if d.ID == "" || !d.View {
				continue
			}
			keep = append(keep, d.ID)
			if _, e := tx.Exec(`INSERT INTO user_devices(username,device_id,can_view,can_control,source) VALUES(?,?,1,?,'manual')
 ON CONFLICT(username,device_id) DO UPDATE SET can_view=1,can_control=excluded.can_control,source=CASE WHEN excluded.can_control THEN 'manual' ELSE source END`, user, d.ID, d.Control); e != nil {
				return 0, 0, e
			}
		}
	}
	ids, _ := json.Marshal(keep)
	if _, e := tx.Exec("DELETE FROM user_devices WHERE username=? AND device_id NOT IN (SELECT value FROM json_each(?))", user, string(ids)); e != nil {
		return 0, 0, e
	}
	if configs != nil {
		if _, e := tx.Exec("DELETE FROM user_alas_configs WHERE username=?", user); e != nil {
			return 0, 0, e
		}
		seen := map[string]bool{}
		def := ""
		for _, c := range configs {
			name := alas.Name(c.Config)
			key := strings.ToLower(name)
			if name == "" || seen[key] || strings.IndexFunc(name, unicode.IsSpace) >= 0 {
				return 0, 0, errGrant
			}
			seen[key] = true
			if c.Enabled != nil && !*c.Enabled {
				continue
			}
			if c.ID != "" {
				var conflict bool
				if e := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM user_alas_configs WHERE config_key=? AND device_id<>?)", key, c.ID).Scan(&conflict); e != nil || conflict {
					return 0, 0, errGrant
				}
				if !admin && !slices.Contains(keep, c.ID) {
					if !c.Grant {
						return 0, 0, errGrant
					}
					if _, e := tx.Exec("INSERT INTO user_devices(username,device_id,can_view,can_control,source) VALUES(?,?,1,0,'alas')", user, c.ID); e != nil {
						return 0, 0, e
					}
					keep = append(keep, c.ID)
				}
			}
			if c.Default && def == "" {
				def = key
			}
			if _, e := tx.Exec("INSERT INTO user_alas_configs(username,config_name,config_key,device_id,can_run,can_edit,is_default,updated_at) VALUES(?,?,?,nullif(?,''),?,?,0,unixepoch())", user, name, key, c.ID, c.Run, c.Edit); e != nil {
				return 0, 0, e
			}
		}
		if _, e := tx.Exec(`UPDATE user_alas_configs SET is_default=1 WHERE username=? AND config_key=coalesce(nullif(?,''),(SELECT config_key FROM user_alas_configs WHERE username=? ORDER BY rowid LIMIT 1))`, user, def, user); e != nil {
			return 0, 0, e
		}
		if _, e := tx.Exec(`DELETE FROM user_devices WHERE username=? AND source='alas' AND NOT EXISTS(SELECT 1 FROM user_alas_configs WHERE username=user_devices.username AND device_id=user_devices.device_id)`, user); e != nil {
			return 0, 0, e
		}
	}
	if !admin {
		if _, e := tx.Exec(`DELETE FROM control_locks WHERE username=? AND NOT EXISTS(SELECT 1 FROM user_devices WHERE username=control_locks.username AND device_id=control_locks.device_id AND can_view=1 AND can_control=1)`, user); e != nil {
			return 0, 0, e
		}
	}
	var n, m int
	e := tx.QueryRow("SELECT (SELECT count(*) FROM user_devices WHERE username=?),(SELECT count(*) FROM user_alas_configs WHERE username=?)", user, user).Scan(&n, &m)
	return n, m, e
}

// permissionMatrix performs the replacement in one SQLite transaction before remote template sync.
func (s *Server) permissionMatrix(w http.ResponseWriter, r *http.Request) {
	user := chi.URLParam(r, "username")
	var m M
	if !body(w, r, &m) {
		return
	}
	raw, ok := m["device_permissions"]
	if !ok {
		raw = m["devicePermissions"]
	}
	devices, ok := s.matrixRows(raw)
	if !ok {
		fail(w, 400, "invalid device permissions")
		return
	}
	raw, submitted := m["alas_assignments"]
	if !submitted {
		raw, submitted = m["alasAssignments"]
	}
	var configs []matrixRow
	if submitted {
		configs, ok = s.matrixRows(raw)
		if !ok {
			fail(w, 400, "invalid ALAS assignments")
			return
		}
	}
	previous, e := s.userConfigNames(user)
	if e != nil {
		fail(w, 503, "bindings unavailable")
		return
	}
	tx, e := s.db.Begin()
	if e != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	defer tx.Rollback()
	n, count, e := replaceGrants(tx, user, devices, configs)
	if e != nil {
		fail(w, 400, "invalid permission matrix")
		return
	}
	if tx.Commit() != nil {
		fail(w, 503, "permission update failed")
		return
	}
	s.refreshMedia(user)
	result := M{"ok": true, "device_permissions": n, "alas_assignments": count}
	if submitted {
		names, e := s.userConfigNames(user)
		if e != nil {
			fail(w, 503, "bindings unavailable")
			return
		}
		added, removed := []string{}, []string{}
		for _, name := range previous {
			if !slices.Contains(names, name) {
				removed = append(removed, name)
			}
		}
		for _, name := range names {
			if !slices.Contains(previous, name) {
				added = append(added, name)
			}
		}
		if len(removed) > 0 {
			result["push_cleanup"] = s.syncTemplates(r.Context(), user, removed, true)
		}
		if len(added) > 0 {
			result["push_setup"] = s.syncTemplates(r.Context(), user, added, false)
		}
	}
	u := current(r)
	u.action = "permission_matrix_replace"
	if user != u.Name {
		s.notice(user, "permission_changed", "info", "/", "", M{"actor": u.Name, "scope": "device"})
	}
	data, e := s.permissionData()
	if e != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	all, e := s.assignments(nil, "")
	if e != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	data["assignments"] = all
	data["bindings"] = primaryBindings(data["users"].([]M), all)
	data["ok"] = true
	result["alas"] = data
	s.permissionRows(w, r, result)
}
