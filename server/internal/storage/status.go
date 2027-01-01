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

// CredentialStatus uses a read-only connection and never emits a credential or initializes the store.
func CredentialStatus(dir string) error {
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

// rotationStatus reads one SQLite snapshot and never returns credentials.
func (s *Store) rotationStatus() (map[string]any, error) {
	values, err := encryptedSettings(s.DB)
	if err != nil {
		return nil, err
	}
	password, push := values["alas_password"], values["push_onepush_config"]
	key := s.CurrentKeyStatus()
	previous := strings.TrimSpace(os.Getenv(keyEnv+"_PREVIOUS")) != ""
	_, prevErr := s.aead(true)
	status := map[string]any{
		"ok": true, "state": "empty", "format": "empty", "decryptable": password == "", "key_source": nil, "needs_rotation": false,
		"current_key_configured": key["configured"], "current_key_valid": key["valid"],
		"previous_key_configured": previous, "previous_key_valid": !previous || prevErr == nil,
	}
	failed := func(state string) (map[string]any, error) {
		status["ok"], status["state"], status["needs_rotation"] = false, state, true
		return status, errors.New(state)
	}
	if password != "" {
		if !strings.HasPrefix(password, "a1:") {
			status["format"] = "legacy"
			return failed("plaintext_legacy")
		}
		status["format"] = "a1"
		_, old, err := s.unseal("a1:", password)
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
	if raw := values["rds_invite"]; raw != "" {
		_, old, err := s.unseal("d1:", raw)
		if err != nil {
			status["decryptable"] = false
			return failed("rds_unreadable")
		}
		if old {
			status["needs_rotation"] = true
		}
	}
	for k, raw := range values {
		if !strings.HasPrefix(k, "alas_relay_backup:") {
			continue
		}
		_, old, err := s.unseal("r1:", raw)
		if err != nil {
			return failed("relay_unreadable")
		}
		if old {
			status["needs_rotation"] = true
		}
	}
	if key["valid"] != true {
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
