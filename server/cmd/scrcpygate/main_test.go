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

// TestCommands verifies administrator recovery revokes sessions without printing credentials.
func TestCommands(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("WEB_SCRCPY_DATA_DIR", dir)
	for _, args := range [][]string{{"reset-admin", "unexpected"}, {"initial-password"}, {"bootstrap-admin"}, {"python", "-m", "app.cli"}} {
		if run(args) == nil {
			t.Fatal("unexpected command accepted", args)
		}
	}
	if _, e := os.Stat(filepath.Join(dir, "webscrcpy.db")); !os.IsNotExist(e) {
		t.Fatal("invalid command initialized store")
	}
	s, e := storage.Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	if _, err := s.Exec("INSERT INTO users(username,password_hash,role,created_at) VALUES('viewer','unused','user','today')"); err != nil {
		t.Fatal(err)
	}
	if err := resetAdmin(s, "sample-admin-only"); err != nil {
		t.Fatal(err)
	}
	var role string
	if err := s.QueryRow("SELECT role FROM users WHERE username='viewer'").Scan(&role); err != nil || role != "user" {
		t.Fatal(role, err)
	}
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	prev := os.Stdin
	os.Stdin = r
	defer func() { os.Stdin = prev }()
	w.WriteString("my-new-admin-password\n")
	w.Close()
	if _, e = s.Exec("INSERT INTO sessions VALUES('x','admin','csrf',1,2,2,2,NULL,NULL,NULL,NULL); INSERT INTO oidc_links VALUES('admin','https://id.example','id')"); e != nil {
		t.Fatal(e)
	}
	for _, cmd := range [][]string{{"reset-admin"}, {"generate-alas-key"}, {"ban", "192.0.2.55", "--preset", "1h"}, {"unban", "192.0.2.55"}} {
		if e = run(cmd); e != nil {
			t.Fatal(cmd, e)
		}
	}
	var hash string
	if err = s.QueryRow("SELECT password_hash FROM users WHERE username='admin'").Scan(&hash); err != nil || !storage.CheckPassword("my-new-admin-password", hash) {
		t.Fatal("reset failed", err)
	}
	var n, m int
	if e = s.QueryRow("SELECT count(*)+(SELECT count(*) FROM oidc_links),(SELECT count(*) FROM ip_ban_events) FROM sessions").Scan(&n, &m); e != nil || n != 0 || m != 2 {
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
