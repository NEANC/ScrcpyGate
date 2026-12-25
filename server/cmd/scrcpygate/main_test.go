package main

import (
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
