package storage

import (
	"database/sql"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// TokenStatus uses a read-only connection and never emits a credential or initializes the store.
func TokenStatus(dir string) error {
	path, e := filepath.Abs(filepath.Join(dir, "webscrcpy.db"))
	if e != nil {
		return e
	}
	path = filepath.ToSlash(path)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	u := url.URL{Scheme: "file", Path: path}
	db, e := sql.Open("sqlite", u.String()+"?mode=ro")
	if e != nil {
		return e
	}
	defer db.Close()
	var raw string
	if e = db.QueryRow("SELECT value FROM settings WHERE key='alas_token'").Scan(&raw); e != nil {
		return e
	}
	state := "empty"
	if raw != "" {
		state = "encrypted"
		_, e = (&Store{DB: db, Dir: dir}).Unseal("v1:", raw)
		if e != nil {
			state = "unavailable"
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": e == nil, "state": state, "decryptable": e == nil && raw != ""}); err != nil {
		return err
	}
	return e
}

// ListBans reads current and past decisions without returning session data.
func (s *Store) ListBans() ([]map[string]any, error) {
	rows, e := s.Query("SELECT ip,permanent,expires_ts,reason,actor,revoked_ts IS NULL AND (permanent=1 OR expires_ts>unixepoch()),max(0,expires_ts-unixepoch()) FROM ip_bans ORDER BY updated_ts DESC LIMIT 200")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var ip, reason, actor string
		var permanent, active bool
		var expires, remaining *int64
		if e = rows.Scan(&ip, &permanent, &expires, &reason, &actor, &active, &remaining); e != nil {
			return nil, e
		}
		items = append(items, map[string]any{"ip": ip, "reason": reason, "actor": actor, "permanent": permanent, "active": active, "expires_ts": expires, "remaining_seconds": remaining})
	}
	return items, rows.Err()
}
