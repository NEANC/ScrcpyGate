// Package storage owns the generation-three SQLite database and credential formats.
package storage

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"golang.org/x/crypto/scrypt"
	_ "modernc.org/sqlite"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

//go:embed schema.sql
var schema string

type Store struct {
	*sql.DB
	Dir        string
	deviceSalt string
}

// openSQLite shares the file permissions and per-connection pragmas between both databases.
func openSQLite(dir, name string) (*sql.DB, error) {
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	path, e := filepath.Abs(filepath.Join(dir, name))
	if e != nil {
		return nil, e
	}
	f, e := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	f.Close()
	path = filepath.ToSlash(path)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	u := url.URL{Scheme: "file", Path: path}
	db, e := sql.Open("sqlite", u.String()+"?_pragma=busy_timeout(10000)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)&_txlock=immediate")
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(8)
	return db, nil
}

// OpenCodecCache shares the disposable Python cache without blocking the main database.
func OpenCodecCache(dir string) (*sql.DB, error) {
	db, err := openSQLite(dir, "codec-cache.db")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err = db.Exec("PRAGMA busy_timeout=300; CREATE TABLE IF NOT EXISTS avc (id TEXT PRIMARY KEY, expires INTEGER, report TEXT)"); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// Open uses SQLite writer serialization, a busy timeout on each connection and WAL readers.
func Open(dir string) (*Store, error) {
	db, e := openSQLite(dir, "webscrcpy.db")
	if e != nil {
		return nil, e
	}
	s := &Store{DB: db, Dir: dir}
	if e = s.setup(); e != nil {
		db.Close()
		return nil, e
	}
	return s, nil
}

// setup initializes an empty database or a copy of the supported Python schema atomically.
func (s *Store) setup() error {
	var version, count int
	if e := s.QueryRow("PRAGMA user_version").Scan(&version); e != nil {
		return e
	}
	if e := s.QueryRow("SELECT count(*) FROM sqlite_master WHERE type='table'").Scan(&count); e != nil {
		return e
	}
	if (version != 0 || count > 0) && version != 3 {
		return fmt.Errorf("unsupported schema %d, upgrade with ScrcpyGate 2f9cbad first", version)
	}
	if _, e := s.Exec("PRAGMA journal_mode=WAL"); e != nil {
		return e
	}
	tx, e := s.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if _, e = tx.Exec(schema); e != nil {
		return e
	}
	if _, e = tx.Exec("INSERT INTO settings(key,value) VALUES('device_public_salt',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE settings.value=''", Token(32)); e != nil {
		return e
	}
	if e = tx.QueryRow("SELECT value FROM settings WHERE key='device_public_salt'").Scan(&s.deviceSalt); e != nil {
		return e
	}
	return tx.Commit()
}

// PublicID uses the same per-database salt as the Python device catalog.
func (s *Store) PublicID(id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(s.deviceSalt))
	mac.Write([]byte(id))
	return "dev_" + hex.EncodeToString(mac.Sum(nil)[:9])
}

// ResolveDevice accepts existing legacy IDs and public references.
func (s *Store) ResolveDevice(ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	var id string
	e := s.QueryRow("SELECT id FROM devices WHERE id=?", ref).Scan(&id)
	if !errors.Is(e, sql.ErrNoRows) || len(ref) != 22 || !strings.HasPrefix(ref, "dev_") {
		return id, e
	}
	rows, e := s.Query("SELECT id FROM devices")
	if e != nil {
		return "", e
	}
	defer rows.Close()
	for rows.Next() {
		if e = rows.Scan(&id); e != nil {
			return "", e
		}
		if s.PublicID(id) == ref {
			return id, nil
		}
	}
	if e = rows.Err(); e != nil {
		return "", e
	}
	return "", sql.ErrNoRows
}

// Setting reads an optional setting. Security-critical reads use QueryRow directly.
func (s *Store) Setting(key, fallback string) string {
	var value string
	if s.QueryRow("SELECT value FROM settings WHERE key=?", key).Scan(&value) != nil {
		return fallback
	}
	return value
}

// Save commits a related set of settings together.
func (s *Store) Save(m map[string]string) error {
	tx, e := s.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	for k, v := range m {
		if _, e = tx.Exec("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", k, v); e != nil {
			return e
		}
	}
	return tx.Commit()
}

// Token generates cookie-safe random bytes without padding.
func Token(n int) string { return base64.RawURLEncoding.EncodeToString(random(n)) }

// random obtains new salt, key or nonce bytes.
func random(n int) []byte { b := make([]byte, n); rand.Read(b); return b }

// Digest is the database representation of a browser session identifier.
func Digest(v string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(v))) }

// HashPassword writes the PBKDF2 format also consumed by the original application.
func HashPassword(password string) string {
	salt := random(32)
	n, _ := strconv.Atoi(os.Getenv("PASSWORD_PBKDF2_ITERATIONS"))
	if n == 0 {
		n = 310000
	}
	n = max(100000, min(n, 2000000))
	key, _ := pbkdf2.Key(sha256.New, password, salt, n, 32)
	return fmt.Sprintf("pbkdf2_sha256$%d$%x$%x", n, salt, key)
}

// CheckPassword accepts both native records and migrated Werkzeug password hashes.
func CheckPassword(password, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) == 1 {
		a, b, ok := strings.Cut(stored, ":")
		if !ok {
			return false
		}
		parts = []string{"pbkdf2_sha256", "100000", a, b}
	}
	if len(parts) < 3 {
		return false
	}
	want, e := hex.DecodeString(parts[len(parts)-1])
	if e != nil {
		return false
	}
	var salt, got []byte
	var n int
	switch {
	case len(parts) == 4 && parts[0] == "pbkdf2_sha256":
		salt, e = hex.DecodeString(parts[2])
		if e != nil || len(salt) < 16 || len(salt) > 64 {
			return false
		}
		n, _ = strconv.Atoi(parts[1])
	case len(parts) == 3 && strings.HasPrefix(parts[0], "pbkdf2:sha256:"):
		salt = []byte(parts[1])
		n, _ = strconv.Atoi(strings.TrimPrefix(parts[0], "pbkdf2:sha256:"))
	case len(parts) == 3 && strings.HasPrefix(parts[0], "scrypt:"):
		var r, p int
		if _, e = fmt.Sscanf(parts[0], "scrypt:%d:%d:%d", &n, &r, &p); e != nil || n < 2 || n > 131072 || r < 1 || r > 8 || p < 1 || p > 4 || len(want) != 64 {
			return false
		}
		got, e = scrypt.Key([]byte(password), []byte(parts[1]), n, r, p, 64)
		return e == nil && subtle.ConstantTimeCompare(want, got) == 1
	default:
		return false
	}
	if n < 1 || n > 2000000 || len(want) != 32 {
		return false
	}
	got, e = pbkdf2.Key(sha256.New, password, salt, n, 32)
	return e == nil && subtle.ConstantTimeCompare(want, got) == 1
}

// PruneInitialPassword expires the bootstrap file without extending its lifetime on restart.
func (s *Store) PruneInitialPassword(now time.Time) {
	path := filepath.Join(s.Dir, "initial_admin_password.txt")
	if info, err := os.Lstat(path); err == nil && (info.Mode()&os.ModeSymlink != 0 || info.Mode().IsRegular() && now.Sub(info.ModTime()) >= 24*time.Hour) {
		os.Remove(path)
	}
}

// InitAdmin returns a generated password only to the invocation that actually created the account.
func (s *Store) InitAdmin(password string, writeFile bool) (string, error) {
	tx, e := s.Begin()
	if e != nil {
		return "", e
	}
	defer tx.Rollback()
	s.PruneInitialPassword(time.Now())
	var count int
	if e = tx.QueryRow("SELECT count(*) FROM users WHERE role='admin'").Scan(&count); e != nil || count > 0 {
		return "", e
	}
	generated := password == ""
	if generated {
		password = Token(24)
	} else if len([]rune(password)) < 12 {
		return "", errors.New("administrator password must have at least 12 characters")
	}
	if _, e = tx.Exec("INSERT INTO users(username,password_hash,role,created_at,must_change_password) VALUES('admin',?,'admin',?,?)", HashPassword(password), time.Now().Format(time.DateTime), generated); e != nil {
		return "", e
	}
	if !generated {
		return "", tx.Commit()
	}
	path := filepath.Join(s.Dir, "initial_admin_password.txt")
	if writeFile {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return "", err
		}
		_, e = f.WriteString(password + "\n")
		if err = f.Close(); e == nil {
			e = err
		}
	}
	if e == nil {
		e = tx.Commit()
	}
	if e != nil {
		if writeFile {
			os.Remove(path)
		}
		return "", e
	}
	return password, nil
}
