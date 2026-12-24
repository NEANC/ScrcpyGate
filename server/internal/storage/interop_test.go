package storage

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestPythonRoundTrip verifies credentials and retained session IDs in both runtimes.
func TestPythonRoundTrip(t *testing.T) {
	if os.Getenv("SG_PYTHON_INTEROP") != "1" {
		t.Skip("set SG_PYTHON_INTEROP=1 in the Python reference environment")
	}
	dir := t.TempDir()
	t.Setenv("ALAS_TOKEN_ENCRYPTION_KEY", strings.Repeat("1a", 32))
	t.Setenv("WEB_SCRCPY_DATA_DIR", dir)
	t.Setenv("INITIAL_ADMIN_PASSWORD", "admin-reference-test")
	// Run imports in a fresh process, with an empty data directory.
	python := func(code string) string {
		cmd := exec.Command("python", "-c", code)
		cmd.Dir = filepath.Join("..", "..", "..")
		out, e := cmd.CombinedOutput()
		if e != nil {
			t.Fatalf("%v %s", e, out)
		}
		return strings.TrimSpace(string(out))
	}
	sid := python(`from app import storage as s, alas_secrets as a
s.init_db()
s.set_settings({"alas_token":a.encrypt_token("sample"),"push_onepush_config":a.encrypt_push_config("test")})
print(s.create_session("admin")["sid"])`)
	db, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	var hash string
	if e = db.QueryRow("SELECT password_hash FROM users JOIN sessions USING(username) WHERE sid=?", Digest(sid)).Scan(&hash); e != nil || !CheckPassword("admin-reference-test", hash) {
		t.Fatal("legacy session", e)
	}
	for k, prefix := range map[string]string{"alas_token": "v1:", "push_onepush_config": "p1:"} {
		value, e := db.Unseal(prefix, db.Setting(k, ""))
		if e != nil {
			t.Fatal(e)
		}
		b, e := db.Seal(prefix, value+"2")
		if e != nil {
			t.Fatal(e)
		}
		if e = db.Save(map[string]string{k: b}); e != nil {
			t.Fatal(e)
		}
	}
	if _, e = db.Exec("UPDATE users SET password_hash=?", HashPassword("new-test-password")); e != nil {
		t.Fatal(e)
	}
	db.Close()
	python(`from app import storage as s, alas_secrets as a
s.init_db()
assert s.authenticate("admin","new-test-password")
values=s.get_settings(["alas_token","push_onepush_config"])
assert a.decrypt_token(values["alas_token"])[0]=="sample2"
assert a.decrypt_push_config(values["push_onepush_config"])=="test2"`)
}

// TestAuditHead ensures an empty store has a valid audit chain before the first write.
func TestAuditHead(t *testing.T) {
	db, e := Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	var n int
	if e = db.QueryRow("select event_count from audit_integrity_state where singleton=1").Scan(&n); e != nil || n != 0 {
		t.Fatal(e)
	}
}
