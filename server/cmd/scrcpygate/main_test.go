package main

import (
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestCommands checks reset revocation, restricted password output and ban state.
func TestCommands(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("WEB_SCRCPY_DATA_DIR", dir)
	t.Setenv("INITIAL_ADMIN_PASSWORD", "sample-admin-only")
	t.Setenv("SCRCPYGATE_SHOW_GENERATED_PASSWORD", "false")
	if run([]string{"reset-admin"}) == nil {
		t.Fatal("printed password without opt-in")
	}
	if _, e := os.Stat(filepath.Join(dir, "webscrcpy.db")); !os.IsNotExist(e) {
		t.Fatal("unauthorized reset initialized store")
	}
	t.Setenv("SCRCPYGATE_SHOW_GENERATED_PASSWORD", "true")
	if e := run([]string{"bootstrap-admin"}); e != nil {
		t.Fatal(e)
	}
	s, e := storage.Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	if _, e = s.Exec("INSERT INTO sessions VALUES('x','admin','csrf',1,2,2,2,NULL,NULL,NULL,NULL)"); e != nil {
		t.Fatal(e)
	}
	for _, cmd := range [][]string{{"reset-admin"}, {"generate-alas-key"}, {"ban", "192.0.2.55", "--preset", "1h"}, {"unban", "192.0.2.55"}} {
		if e = run(cmd); e != nil {
			t.Fatal(cmd, e)
		}
	}
	var n, m int
	if e = s.QueryRow("SELECT count(*),(SELECT count(*) FROM ip_ban_events) FROM sessions").Scan(&n, &m); e != nil || n != 0 || m != 2 {
		t.Fatal(n, m, e)
	}
}

// TestHealthcheck uses the configured listener without creating application data or following a redirect.
func TestHealthcheck(t *testing.T) {
	root := filepath.Join(t.TempDir(), "absent")
	t.Setenv("WEB_SCRCPY_DATA_DIR", root)
	t.Setenv("WEB_SCRCPY_INTERNAL_BIND", "0.0.0.0")
	t.Setenv("WEB_SCRCPY_PORT", "70000")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			t.Error(r.URL.Path)
		}
		w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()
	t.Setenv("WEB_SCRCPY_INTERNAL_PORT", strings.Split(srv.URL, ":")[2])
	if err := run([]string{"healthcheck"}); err != nil {
		t.Fatal(err)
	}
	bad := httptest.NewServer(http.RedirectHandler(srv.URL+"/healthz", http.StatusFound))
	defer bad.Close()
	t.Setenv("WEB_SCRCPY_INTERNAL_PORT", strings.Split(bad.URL, ":")[2])
	if run([]string{"healthcheck"}) == nil {
		t.Fatal("followed redirect")
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("healthcheck provisioned data")
	}
}

// TestLegacyCLI models compose run and ensures an existing account never reveals a password.
func TestLegacyCLI(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("WEB_SCRCPY_DATA_DIR", dir)
	t.Setenv("INITIAL_ADMIN_PASSWORD", "")
	t.Setenv("INITIAL_ADMIN_PASSWORD_FILE", "")
	t.Setenv("SCRCPYGATE_SHOW_GENERATED_PASSWORD", "true")
	t.Setenv("SCRCPYGATE_ADMIN_PASSWORD_FILE", "false")
	execCLI := func(args ...string) (string, error) {
		t.Helper()
		out, err := os.CreateTemp(t.TempDir(), "cli")
		if err != nil {
			t.Fatal(err)
		}
		defer out.Close()
		prev := os.Stdout
		os.Stdout = out
		defer func() { os.Stdout = prev }()
		err = run(args)
		out.Seek(0, 0)
		raw, _ := io.ReadAll(out)
		return strings.TrimSpace(string(raw)), err
	}
	legacy := []string{"python", "-m", "app.cli", "bootstrap-admin"}
	file := filepath.Join(dir, "initial_admin_password.txt")
	if out, err := execCLI(legacy...); err != nil || len(out) < 12 {
		t.Fatal("bootstrap failed", err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("password file unexpectedly enabled")
	}
	if out, err := execCLI(legacy...); err != nil || out != "" {
		t.Fatal("repeated bootstrap", err)
	}
	t.Setenv("SCRCPYGATE_ADMIN_PASSWORD_FILE", "true")
	t.Setenv("WEB_SCRCPY_DATA_DIR", t.TempDir())
	file = filepath.Join(os.Getenv("WEB_SCRCPY_DATA_DIR"), "initial_admin_password.txt")
	if out, err := execCLI(legacy...); err != nil || len(out) < 12 {
		t.Fatal("bootstrap with file failed", err)
	}
	if out, err := execCLI("initial-password"); err == nil || out != "" {
		t.Fatal("replayed existing initial password")
	}
	past := time.Now().Add(-25 * time.Hour)
	if err := os.Chtimes(file, past, past); err != nil {
		t.Fatal(err)
	}
	if out, err := execCLI(legacy...); err != nil || out != "" {
		t.Fatal("repeat after expiry", err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("expired password file retained")
	}
	if out, err := execCLI("python", "-m", "app.cli", "unknown"); err == nil || out != "" {
		t.Fatal("unknown command accepted")
	}
}
