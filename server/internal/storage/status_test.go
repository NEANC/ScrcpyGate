package storage

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

// TestRotation keeps the CLI readiness fields aligned with both protected settings.
func TestRotation(t *testing.T) {
	dir := t.TempDir()
	s, e := Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	t.Setenv(keyEnv, "")
	t.Setenv(keyEnv+"_PREVIOUS", "")
	t.Setenv(keyEnv+"_FILE", filepath.Join(dir, ".alas-token-encryption-key"))
	if err := s.Provision(); err != nil {
		t.Fatal("fresh Compose mount", err)
	}
	check := func(want string, rotate bool) {
		t.Helper()
		m, err := s.rotationStatus()
		if err != nil || m["ok"] != true || m["current_key_valid"] != true || m["current_key_configured"] != true || m["state"] != want || m["needs_rotation"] != rotate {
			t.Fatal(m, err)
		}
		b, _ := json.Marshal(m)
		if strings.Contains(string(b), "sample-") {
			t.Fatal("private values in status")
		}
	}
	check("empty", false)
	old := Token(32)
	t.Setenv(keyEnv, old)
	token, _ := s.Seal("a1:", "sample-token")
	push, _ := s.Seal("p1:", "sample-push")
	backup, _ := s.Seal("r1:", "sample-original")
	if err := s.Save(map[string]string{"alas_password": token, "push_onepush_config": push, "alas_relay_backup:demo": backup}); err != nil {
		t.Fatal(err)
	}
	check("current", false)
	t.Setenv(keyEnv+"_PREVIOUS", old)
	t.Setenv(keyEnv, Token(32))
	check("previous", true)
	current, _ := s.Seal("a1:", "sample-token")
	if err := s.Save(map[string]string{"alas_password": current}); err != nil {
		t.Fatal(err)
	}
	check("current", true)
	if err := s.Save(map[string]string{"alas_password": token}); err != nil {
		t.Fatal(err)
	}
	if err := s.Save(map[string]string{"push_onepush_config": "p1:invalid"}); err != nil {
		t.Fatal(err)
	}
	if s.RotateCredentials() == nil || s.Setting("alas_password", "") != token {
		t.Fatal("partial rotation")
	}
	if err := s.Save(map[string]string{"push_onepush_config": push}); err != nil {
		t.Fatal(err)
	}
	if err := s.RotateCredentials(); err != nil {
		t.Fatal(err)
	}
	t.Setenv(keyEnv+"_PREVIOUS", "")
	check("current", false)
	for k, want := range map[string]string{"alas_password": "sample-token", "push_onepush_config": "sample-push", "alas_relay_backup:demo": "sample-original"} {
		v := s.Setting(k, "")
		if clear, e := s.Unseal(v[:3], v); e != nil || clear != want {
			t.Fatal("rotation lost a setting", k)
		}
	}

}

// TestExternalKeyMissing keeps custom mounts and databases with existing data intact.
func TestExternalKeyMissing(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	t.Setenv(keyEnv, "")
	t.Setenv(keyEnv+"_FILE", filepath.Join(s.Dir, "custom"))
	if s.Provision() == nil {
		t.Fatal("created external key")
	}
	t.Setenv(keyEnv+"_FILE", filepath.Join(s.Dir, ".alas-token-encryption-key"))
	if err := s.Save(map[string]string{"push_onepush_config": "p1:sample"}); err != nil {
		t.Fatal(err)
	}
	if s.Provision() == nil {
		t.Fatal("replaced missing key")
	}
}

func TestRDSOnlyRotation(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	old := Token(32)
	t.Setenv(keyEnv, old)
	t.Setenv(keyEnv+"_FILE", filepath.Join(s.Dir, ".alas-token-encryption-key"))
	raw, err := s.Seal("d1:", "sample-device-code")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Save(map[string]string{"rds_invite": raw}); err != nil {
		t.Fatal(err)
	}
	t.Setenv(keyEnv, "")
	t.Setenv(keyEnv+"_PREVIOUS", "")
	if s.Provision() == nil {
		t.Fatal("missing encryption key replaced")
	}
	if m, err := s.rotationStatus(); err == nil || m["state"] != "rds_unreadable" {
		t.Fatal(m, err)
	}
	t.Setenv(keyEnv+"_PREVIOUS", old)
	t.Setenv(keyEnv, Token(32))
	if m, err := s.rotationStatus(); err != nil || m["needs_rotation"] != true {
		t.Fatal(m, err)
	}
	if err := s.RotateCredentials(); err != nil {
		t.Fatal(err)
	}
	t.Setenv(keyEnv+"_PREVIOUS", "")
	if v, err := s.Unseal("d1:", s.Setting("rds_invite", "")); err != nil || v != "sample-device-code" {
		t.Fatal("RDS credential was not rotated")
	}
}
