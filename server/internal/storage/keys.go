package storage

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const keyEnv = "ALAS_TOKEN_ENCRYPTION_KEY"

var purpose = map[string]string{"v1:": "scrcpygate:alas-token:v1", "p1:": "scrcpygate:push-config:v1"}
var errKey = errors.New("invalid or missing ALAS encryption key")

// keyPath locates the shared on-disk key used by the legacy application.
func (s *Store) keyPath() string {
	if path := os.Getenv(keyEnv + "_FILE"); path != "" {
		return path
	}
	return filepath.Join(s.Dir, ".alas-token-encryption-key")
}

// CurrentKeyStatus exposes only the configured source and whether it can be used.
func (s *Store) CurrentKeyStatus() map[string]any {
	_, err := s.aead(false)
	source := "file"
	if strings.TrimSpace(os.Getenv(keyEnv)) != "" {
		source = "env"
	} else if os.IsNotExist(err) {
		source = "none"
	}
	return map[string]any{"source": source, "configured": source != "none", "valid": err == nil}
}

// Provision never replaces a missing key when encrypted records exist.
func (s *Store) Provision() error {
	if _, e := s.aead(false); e == nil || !os.IsNotExist(e) {
		return e
	}
	var count int
	if e := s.QueryRow("SELECT count(*) FROM settings WHERE key IN ('alas_token','push_onepush_config') AND value<>''").Scan(&count); e != nil {
		return e
	}
	if count != 0 || filepath.Clean(s.keyPath()) != filepath.Join(s.Dir, ".alas-token-encryption-key") {
		return errKey
	}
	f, e := os.OpenFile(s.keyPath(), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	_, e = f.WriteString(Token(32) + "\n")
	closeErr := f.Close()
	if e != nil {
		return e
	}
	return closeErr
}

// aead supports injected hex keys and the provisioned URL-safe Base64 format.
func (s *Store) aead(previous bool) (cipher.AEAD, error) {
	v := strings.TrimSpace(os.Getenv(keyEnv))
	if previous {
		v = strings.TrimSpace(os.Getenv(keyEnv + "_PREVIOUS"))
	} else if v == "" {
		b, e := os.ReadFile(s.keyPath())
		if e != nil {
			return nil, e
		}
		v = strings.TrimSpace(string(b))
	}
	var key []byte
	var e error
	if len(v) == 64 {
		key, e = hex.DecodeString(v)
	} else {
		key, e = base64.RawURLEncoding.DecodeString(strings.TrimRight(v, "="))
	}
	if e != nil || len(key) != 32 {
		return nil, errKey
	}
	block, e := aes.NewCipher(key)
	if e != nil {
		return nil, e
	}
	return cipher.NewGCM(block)
}

// Seal binds the stored value to its purpose and a fresh nonce.
func (s *Store) Seal(prefix, value string) (string, error) {
	if purpose[prefix] == "" {
		return "", errKey
	}
	a, e := s.aead(false)
	if e != nil {
		return "", e
	}
	nonce := random(a.NonceSize())
	data := a.Seal(nonce, nonce, []byte(value), []byte(purpose[prefix]))
	return prefix + base64.RawURLEncoding.EncodeToString(data), nil
}

// Unseal permits previous-key reads during rotation and rejects unauthenticated data.
func (s *Store) Unseal(prefix, value string) (string, error) {
	clear, _, err := s.unseal(prefix, value)
	return clear, err
}

// unseal identifies settings still dependent on the previous key.
func (s *Store) unseal(prefix, value string) (string, bool, error) {
	if purpose[prefix] == "" || !strings.HasPrefix(value, prefix) {
		return "", false, errKey
	}
	b, e := base64.RawURLEncoding.DecodeString(strings.TrimRight(value[len(prefix):], "="))
	if e != nil || len(b) < 28 {
		return "", false, errKey
	}
	for _, old := range []bool{false, true} {
		a, e := s.aead(old)
		if e != nil {
			continue
		}
		if text, e := a.Open(nil, b[:12], b[12:], []byte(purpose[prefix])); e == nil {
			return string(text), old, nil
		}
	}
	return "", false, errKey
}

// RotateCredentials reseals both settings atomically before the previous key can be retired.
func (s *Store) RotateCredentials() error {
	if s.legacyTokenPending() {
		return errors.New("finish legacy environment import with the original service first")
	}
	if _, err := s.aead(false); err != nil {
		return err
	}
	tx, err := s.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, item := range []struct{ key, prefix string }{{"alas_token", "v1:"}, {"push_onepush_config", "p1:"}} {
		var raw string
		if err := tx.QueryRow("SELECT coalesce((SELECT value FROM settings WHERE key=?),'')", item.key).Scan(&raw); err != nil {
			return err
		}
		if raw == "" {
			continue
		}
		clear := raw
		if item.prefix == "p1:" || strings.HasPrefix(raw, item.prefix) {
			var old bool
			clear, old, err = s.unseal(item.prefix, raw)
			if err != nil {
				return err
			}
			if !old {
				continue
			}
		}
		sealed, err := s.Seal(item.prefix, clear)
		if err != nil {
			return err
		}
		if _, err = tx.Exec("UPDATE settings SET value=? WHERE key=?", sealed, item.key); err != nil {
			return err
		}
	}
	return tx.Commit()
}
