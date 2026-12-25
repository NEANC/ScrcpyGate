package storage

import (
	"database/sql"
	"encoding/json"
	"errors"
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
	if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
		return errors.New("missing or invalid settings database")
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
	status, e := (&Store{DB: db, Dir: dir}).rotationStatus()
	if status != nil {
		if err := json.NewEncoder(os.Stdout).Encode(status); err != nil {
			return err
		}
	}
	return e
}

// legacyTokenPending leaves any pending first-generation import to the original service.
func (s *Store) legacyTokenPending() bool {
	path := filepath.Join(s.Dir, ".env")
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return false
	}
	if err != nil || !info.Mode().IsRegular() {
		return true
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return true
	}
	for line := range strings.SplitSeq(string(b), "\n") {
		key, value, _ := strings.Cut(line, "=")
		name := strings.Join(strings.Fields(key), " ")
		if (name == "ALAS_GYRE_TOKEN" || name == "export ALAS_GYRE_TOKEN") && strings.Trim(value, " \t\r'\"") != "" {
			return true
		}
	}
	return false
}

// rotationStatus reads one SQLite snapshot and never returns either setting's contents.
func (s *Store) rotationStatus() (map[string]any, error) {
	var token, push string
	var migrated bool
	if err := s.QueryRow(`SELECT
		coalesce((SELECT value FROM settings WHERE key='alas_token'),''),
		coalesce((SELECT value FROM settings WHERE key='push_onepush_config'),''),
		EXISTS(SELECT 1 FROM settings WHERE key='_legacy_env_migrated_v1' AND lower(value) IN ('1','true','yes','on'))`).Scan(&token, &push, &migrated); err != nil {
		return nil, err
	}
	_, currentErr := s.aead(false)
	previous := strings.TrimSpace(os.Getenv(keyEnv+"_PREVIOUS")) != ""
	_, prevErr := s.aead(true)
	pending := s.legacyTokenPending()
	status := map[string]any{
		"ok": true, "state": "empty", "format": "empty", "decryptable": token == "", "key_source": nil, "needs_rotation": false,
		"current_key_configured": !os.IsNotExist(currentErr), "current_key_valid": currentErr == nil,
		"previous_key_configured": previous, "previous_key_valid": !previous || prevErr == nil,
		"legacy_env_token_present": pending, "legacy_env_migrated": migrated,
	}
	failed := func(state string) (map[string]any, error) {
		status["ok"], status["state"], status["needs_rotation"] = false, state, true
		return status, errors.New(state)
	}
	if token != "" {
		if !strings.HasPrefix(token, "v1:") {
			status["format"] = "legacy"
			return failed("plaintext_legacy")
		}
		status["format"] = "v1"
		_, old, err := s.unseal("v1:", token)
		if err != nil {
			return failed("unreadable")
		}
		source := "current"
		if old {
			source = "previous"
		}
		status["state"], status["key_source"], status["decryptable"], status["needs_rotation"] = source, source, true, old
	}
	if push != "" {
		_, old, err := s.unseal("p1:", push)
		if err != nil {
			return failed("push_unreadable")
		}
		if old {
			status["needs_rotation"] = true
		}
	}
	if pending {
		return failed("legacy_env_pending")
	}
	if currentErr != nil {
		return failed("key_missing_or_invalid")
	}
	if previous && prevErr != nil {
		return failed("invalid_previous_key")
	}
	return status, nil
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
