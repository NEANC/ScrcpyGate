package api

import (
	"database/sql"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/auth"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/notification"
	"net/http"
	"strings"
	"time"
)

type assignment struct {
	User      string `json:"username,omitempty"`
	Role      string `json:"role,omitempty"`
	Name      string `json:"config_name"`
	Device    string `json:"device_id"`
	Label     string `json:"device_name"`
	Run       bool   `json:"can_run"`
	Edit      bool   `json:"can_edit"`
	Default   bool   `json:"is_default"`
	Updated   int64  `json:"updated_at"`
	Active    *bool  `json:"user_active,omitempty"`
	Effective *bool  `json:"effective,omitempty"`
}
type grant struct {
	automatic string
	User      string  `json:"username"`
	Name      string  `json:"config_name"`
	Device    *string `json:"device_id"`
	Enabled   *bool   `json:"enabled"`
	Default   *bool   `json:"is_default"`
	Run       bool    `json:"can_run"`
	Edit      bool    `json:"can_edit"`
	All       bool    `json:"delete_all"`
	Move      bool    `json:"confirm_move"`
	View      bool    `json:"grant_view"`
}

// assignments checks stored device permissions even when a user omits the device selector.
func (s *Server) assignments(u *request, device string) ([]assignment, error) {
	query := `SELECT b.username,b.config_name,coalesce(b.device_id,''),coalesce(d.name,''),coalesce(d.address,''),b.can_run,b.can_edit,b.is_default,b.updated_at,
 (u.enabled=1 AND (u.expires_at IS NULL OR u.expires_at>unixepoch())) FROM user_alas_configs b JOIN users u ON u.username=b.username LEFT JOIN devices d ON d.id=b.device_id WHERE 1`
	var args []any
	if u != nil {
		if u.Role != "admin" || device == "" {
			query += " AND b.username=?"
			args = append(args, u.Name)
		}
		if u.Role != "admin" {
			query += ` AND d.enabled=1 AND u.enabled=1 AND (u.expires_at IS NULL OR u.expires_at>unixepoch()) AND u.must_change_password=0 AND EXISTS(SELECT 1 FROM user_devices p WHERE p.device_id=d.id AND p.username=b.username AND p.can_view=1)`
		}
		if device != "" {
			query += " AND b.device_id=?"
			args = append(args, device)
		}
		query += " ORDER BY b.username=? DESC,b.is_default DESC,b.config_name"
		args = append(args, u.Name)
	} else {
		query += " ORDER BY b.username,b.is_default DESC,b.config_name"
	}
	rows, e := s.db.Query(query, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []assignment{}
	seen := map[string]bool{}
	for rows.Next() {
		var a assignment
		var address string
		if e = rows.Scan(&a.User, &a.Name, &a.Device, &a.Label, &address, &a.Run, &a.Edit, &a.Default, &a.Updated, &a.Active); e != nil {
			return nil, e
		}
		if a.Label != "" {
			a.Label = notification.Label(a.Label, a.Device, address)
		}
		a.Device = s.db.PublicID(a.Device)
		a.Effective = a.Active
		if u != nil {
			key := strings.ToLower(a.Name)
			if seen[key] {
				continue
			}
			seen[key] = true
			if u.Role == "admin" {
				a.Run = true
				a.Edit = true
			}
			a.User = ""
			a.Active = nil
			a.Effective = nil
			a.Updated = 0
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// saveGrant changes the binding, default and ALAS-owned view permission atomically.
func (s *Server) saveGrant(g grant) (int, any) {
	g.User = strings.TrimSpace(g.User)
	if g.Name != "" {
		g.Name = alas.Name(g.Name)
		if g.Name == "" {
			return 400, "invalid configuration name"
		}
	}
	remove := g.Enabled != nil && !*g.Enabled || g.Enabled == nil && g.Name == ""
	if g.Name == "" && !(remove && g.All) {
		return 400, "configuration name required"
	}
	id := ""
	if g.Device != nil && *g.Device != "" {
		var e error
		if id, e = s.db.ResolveDevice(*g.Device); e != nil {
			return 404, "device not found"
		}
	}
	tx, e := s.db.Begin()
	if e != nil {
		return 503, "database unavailable"
	}
	defer tx.Rollback()
	var role string
	if tx.QueryRow("SELECT role FROM users WHERE username=?", g.User).Scan(&role) != nil {
		return 400, "invalid username"
	}
	key := strings.ToLower(g.Name)
	var old string
	var def bool
	e = tx.QueryRow("SELECT coalesce(device_id,''),is_default FROM user_alas_configs WHERE username=? AND config_key=?", g.User, key).Scan(&old, &def)
	if e != nil && !errors.Is(e, sql.ErrNoRows) {
		return 503, "database unavailable"
	}
	if g.automatic != "" {
		if e == nil {
			return 409, "already_bound"
		}
		var addr string
		if role != "admin" || tx.QueryRow("SELECT coalesce(nullif(address,''),id) FROM devices WHERE id=?", id).Scan(&addr) != nil || addr != g.automatic {
			return 409, "device_conflict"
		}
	}
	if g.Device == nil {
		id = old
	}
	if remove {
		_, e = tx.Exec("DELETE FROM user_alas_configs WHERE username=? AND (config_key=? OR ?='')", g.User, key, key)
	} else {
		if id != "" && old != "" && id != old && !g.Move {
			return 409, M{"code": "alas_binding_move_confirm", "message": "Confirm moving this configuration to the selected device", "config_name": g.Name, "device_id": s.db.PublicID(old), "target_device_id": s.db.PublicID(id)}
		}
		if id != "" {
			var conflict bool
			if e = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM user_alas_configs WHERE config_key=? AND username<>? AND device_id<>?)", key, g.User, id).Scan(&conflict); e != nil {
				return 503, "database unavailable"
			}
			if conflict {
				return 409, "alas_config_device_conflict"
			}
			if role != "admin" {
				var view bool
				if e = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM user_devices WHERE username=? AND device_id=? AND can_view=1)", g.User, id).Scan(&view); e != nil {
					return 503, "database unavailable"
				}
				if !view {
					if !g.View {
						return 409, "device_view_permission_required"
					}
					if _, e = tx.Exec(`INSERT INTO user_devices(username,device_id,can_view,can_control,source) VALUES(?,?,1,0,'alas') ON CONFLICT(username,device_id) DO UPDATE SET can_view=1,can_control=0,source='alas'`, g.User, id); e != nil {
						return 400, "invalid device"
					}
				}
			}
		}
		if g.Default != nil {
			def = *g.Default
		}
		if def {
			if _, e = tx.Exec("UPDATE user_alas_configs SET is_default=0 WHERE username=?", g.User); e != nil {
				return 503, "database unavailable"
			}
		}
		_, e = tx.Exec(`INSERT INTO user_alas_configs(username,config_name,config_key,device_id,can_run,can_edit,is_default,updated_at)
 VALUES(?,?,?,nullif(?,''),?,?,?,unixepoch()) ON CONFLICT(config_key,username) DO UPDATE SET config_name=excluded.config_name,device_id=excluded.device_id,
 can_run=excluded.can_run,can_edit=excluded.can_edit,is_default=excluded.is_default,updated_at=excluded.updated_at`, g.User, g.Name, key, id, g.Run, g.Edit, def)
	}
	if e != nil {
		return 400, "invalid ALAS binding"
	}
	if _, e = tx.Exec(`UPDATE user_alas_configs SET is_default=1 WHERE rowid=(SELECT rowid FROM user_alas_configs WHERE username=? ORDER BY config_name LIMIT 1)
 AND NOT EXISTS(SELECT 1 FROM user_alas_configs WHERE username=? AND is_default=1)`, g.User, g.User); e != nil {
		return 503, "database unavailable"
	}
	if _, e = tx.Exec(`DELETE FROM user_devices WHERE username=? AND source='alas' AND NOT EXISTS(SELECT 1 FROM user_alas_configs WHERE username=user_devices.username AND device_id=user_devices.device_id)`, g.User); e != nil {
		return 503, "database unavailable"
	}
	if tx.Commit() != nil {
		return 503, "database unavailable"
	}
	s.refreshMedia(g.User)
	return 200, nil
}

// adminUsers returns a safe account projection shared by permission panels.
func (s *Server) adminUsers() ([]M, error) {
	rows, e := s.db.Query("SELECT username,role,created_at,must_change_password,expires_at,enabled,alas_visible,last_login_at,coalesce(last_login_ip,''),password_reminder_pending,qq FROM users ORDER BY username")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	users := []M{}
	for rows.Next() {
		var u auth.Session
		var created, qq string
		var enabled bool
		var must, reminder int
		if e = rows.Scan(&u.Name, &u.Role, &created, &must, &u.Expires, &enabled, &u.Visible, &u.Login, &u.IP, &reminder, &qq); e != nil {
			return nil, e
		}
		item := u.Public()
		item["must_change_password"], item["password_reminder_pending"] = must, reminder
		item["enabled"] = enabled
		item["is_active"] = enabled && u.Active()
		item["created_at"] = created
		item["qq"] = qq
		users = append(users, item)
	}
	return users, rows.Err()
}

// permissionData projects user and device choices for both permission editors.
func (s *Server) permissionData() (M, error) {
	users, e := s.adminUsers()
	if e != nil {
		return nil, e
	}
	rows, e := s.db.Query("SELECT id,name,address,enabled FROM devices ORDER BY name,id")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	devices := []M{}
	for rows.Next() {
		var id, name, address string
		var enabled bool
		if e = rows.Scan(&id, &name, &address, &enabled); e != nil {
			return nil, e
		}
		public := s.db.PublicID(id)
		devices = append(devices, M{"device_id": public, "public_id": public, "name": notification.Label(name, address, id), "enabled": enabled})
	}
	return M{"users": users, "devices": devices}, rows.Err()
}

// permissions expands the device grid without granting implicit access to inactive accounts.
func (s *Server) permissions(w http.ResponseWriter, r *http.Request) {
	data, e := s.permissionData()
	if e != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	s.permissionRows(w, r, data)
}

// permissionRows adds the effective device permissions to either management response.
func (s *Server) permissionRows(w http.ResponseWriter, r *http.Request, data M) {
	rows, e := s.db.Query(`SELECT u.username,d.id,p.username IS NOT NULL,coalesce(p.can_view,0),coalesce(p.can_control,0),d.enabled,
 (u.enabled=1 AND (u.expires_at IS NULL OR u.expires_at>?)) FROM users u CROSS JOIN devices d LEFT JOIN user_devices p ON p.username=u.username AND p.device_id=d.id
 WHERE u.role<>'admin' ORDER BY u.username,d.name`, time.Now().Unix())
	if e != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	defer rows.Close()
	items := []M{}
	for rows.Next() {
		var name, id string
		var assigned, view, control, enabled, active bool
		if e = rows.Scan(&name, &id, &assigned, &view, &control, &enabled, &active); e != nil {
			fail(w, 503, "permissions unavailable")
			return
		}
		items = append(items, M{"username": name, "device_id": id, "public_device_id": s.db.PublicID(id), "assigned": assigned, "can_view": view, "can_control": control && view, "device_enabled": enabled, "user_active": active, "effective": view && enabled && active})
	}
	if rows.Err() != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	devices, e := s.deviceList(current(r), true)
	if e != nil {
		fail(w, 503, "devices unavailable")
		return
	}
	data["devices"] = devices
	if r.Method == "PUT" {
		data["ok"] = true
	}
	data["permissions"] = items
	reply(w, 200, data)
}

// alasPermissions returns both the primary assignment and all device-scoped bindings.
func (s *Server) alasPermissions(w http.ResponseWriter, r *http.Request) {
	var syncResult M
	var field string
	if r.Method == "PUT" {
		var g grant
		if !body(w, r, &g) {
			return
		}
		names := []string{alas.Name(g.Name)}
		if g.All && g.Name == "" {
			var e error
			names, e = s.userConfigNames(g.User)
			if e != nil {
				fail(w, 503, "bindings unavailable")
				return
			}
		}
		code, detail := s.saveGrant(g)
		if code != 200 {
			reply(w, code, M{"detail": detail})
			return
		}
		current(r).action = "alas_binding_set"
		if g.Enabled != nil && !*g.Enabled || g.All && g.Name == "" {
			current(r).action = "alas_binding_delete"
			field = "push_cleanup"
			syncResult = s.syncTemplates(r.Context(), g.User, names, true)
		} else {
			field = "push_setup"
			syncResult = s.syncTemplate(r.Context(), g.User, names[0], false)
		}
	}
	out, e := s.permissionData()
	if e != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	all, e := s.assignments(nil, "")
	if e != nil {
		fail(w, 503, "permissions unavailable")
		return
	}
	if field != "" {
		out[field] = syncResult
	}
	out["assignments"] = all
	out["bindings"] = primaryBindings(out["users"].([]M), all)
	out["ok"] = true
	reply(w, 200, out)
}

// primaryBindings keeps unassigned accounts visible without creating a grant.
func primaryBindings(users []M, all []assignment) []assignment {
	byName := map[string]assignment{}
	for _, a := range all {
		if _, seen := byName[a.User]; !seen || a.Default {
			byName[a.User] = a
		}
	}
	out := make([]assignment, 0, len(users))
	for _, u := range users {
		name := u["username"].(string)
		a := byName[name]
		a.User, a.Role = name, u["role"].(string)
		active := u["is_active"] == true
		effective := active && a.Name != ""
		a.Active, a.Effective = &active, &effective
		out = append(out, a)
	}
	return out
}
