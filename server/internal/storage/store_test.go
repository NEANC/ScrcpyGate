package storage

import (
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// TestStore checks fresh schema, existing settings and durable parallel writes.
func TestStore(t *testing.T) {
	dir := t.TempDir()
	db, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = db.InitAdmin("regression-password", false); e != nil {
		t.Fatal(e)
	}
	var hash, mode string
	if e = db.QueryRow("select password_hash from users where username='admin'").Scan(&hash); e != nil || !CheckPassword("regression-password", hash) || CheckPassword("wrong", hash) {
		t.Fatal(e)
	}
	if e = db.QueryRow("PRAGMA journal_mode").Scan(&mode); e != nil || mode != "wal" {
		t.Fatal(e, mode)
	}
	var group sync.WaitGroup
	for i := range 12 {
		group.Go(func() {
			if _, e := db.Exec("INSERT INTO settings(key,value) VALUES(?,?)", i, "saved"); e != nil {
				t.Error(e)
			}
		})
	}
	group.Wait()
	db.Close()
	db, e = Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	if _, e = db.InitAdmin("different-value", false); e != nil {
		t.Fatal(e)
	}
	if db.Setting("10", "") != "saved" || db.Setting("max_fps", "") != "30" {
		t.Fatal("lost settings")
	}
	if _, e := os.Stat(filepath.Join(dir, "webscrcpy.db")); e != nil {
		t.Fatal(e)
	}
	var n int
	if e = db.QueryRow("SELECT count(*) FROM users WHERE password_hash=?", hash).Scan(&n); e != nil || n != 1 {
		t.Fatal("overwrote admin", e)
	}
}

// TestSecret checks key rotation, format separation and provisioning after restart.
func TestSecret(t *testing.T) {
	dir := t.TempDir()
	for _, k := range []string{"ALAS_TOKEN_ENCRYPTION_KEY", "ALAS_TOKEN_ENCRYPTION_KEY_FILE", "ALAS_TOKEN_ENCRYPTION_KEY_PREVIOUS"} {
		t.Setenv(k, "")
	}
	db, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	if e = db.Provision(); e != nil {
		t.Fatal(e)
	}
	p, e := db.Seal("p1:", "测试")
	if e != nil || !strings.HasPrefix(p, "p1:") {
		t.Fatal(e)
	}
	if _, e = db.Unseal("v1:", p); e == nil {
		t.Fatal("accepted push config as ALAS token")
	}
	key, e := os.ReadFile(filepath.Join(dir, ".alas-token-encryption-key"))
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("ALAS_TOKEN_ENCRYPTION_KEY_PREVIOUS", strings.TrimSpace(string(key)))
	t.Setenv("ALAS_TOKEN_ENCRYPTION_KEY", hex.EncodeToString(make([]byte, 32)))
	if text, e := db.Unseal("p1:", p); e != nil || text != "测试" {
		t.Fatal(e)
	}
}
