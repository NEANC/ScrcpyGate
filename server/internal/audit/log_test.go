package audit

import (
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// TestFlush checks that shutdown commits the audit chain and matching access records.
func TestFlush(t *testing.T) {
	dir := t.TempDir()
	s, e := storage.Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	log := Start(s)
	for range 3 {
		log.Write(Event{User: "demo", Role: "user", Action: "login_success", Route: "/api/auth/login", Method: "POST", Status: 200, Agent: "测试 & <ok>"})
	}
	log.Close()
	var a, b int
	if e = s.QueryRow("SELECT event_count,(SELECT count(*) FROM access_records) FROM audit_integrity_state").Scan(&a, &b); e != nil || a != 3 || b != 3 {
		t.Fatal(a, b, e)
	}
	if os.Getenv("SG_PYTHON_INTEROP") == "1" {
		t.Setenv("WEB_SCRCPY_DATA_DIR", dir)
		cmd := exec.Command("python", "-c", "from app import storage as s; result=s.verify_audit_integrity(); assert result['ok'], result")
		cmd.Dir = filepath.Join("..", "..", "..")
		if out, e := cmd.CombinedOutput(); e != nil {
			t.Fatal(string(out), e)
		}
	}
	if e = Maintain(s, time.Now().Add(60*24*time.Hour)); e != nil {
		t.Fatal(e)
	}
	if e = s.QueryRow("SELECT event_count,pruned_count FROM audit_integrity_state").Scan(&a, &b); e != nil || a != 0 || b != 3 {
		t.Fatal(a, b, e)
	}
}
