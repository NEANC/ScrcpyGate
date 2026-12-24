package main

import (
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"os"
	"path/filepath"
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
