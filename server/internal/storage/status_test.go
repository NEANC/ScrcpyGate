package storage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestRotation keeps the existing deploy script's readiness fields aligned with both protected settings.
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
	token, _ := s.Seal("v1:", "sample-token")
	push, _ := s.Seal("p1:", "sample-push")
	if err := s.Save(map[string]string{"alas_token": token, "push_onepush_config": push}); err != nil {
		t.Fatal(err)
	}
	check("current", false)
	t.Setenv(keyEnv+"_PREVIOUS", old)
	t.Setenv(keyEnv, Token(32))
	check("previous", true)
	current, _ := s.Seal("v1:", "sample-token")
	if err := s.Save(map[string]string{"alas_token": current}); err != nil {
		t.Fatal(err)
	}
	check("current", true)
	if err := s.Save(map[string]string{"alas_token": token}); err != nil {
		t.Fatal(err)
	}
	if err := s.Save(map[string]string{"push_onepush_config": "p1:invalid"}); err != nil {
		t.Fatal(err)
	}
	if s.RotateCredentials() == nil || s.Setting("alas_token", "") != token {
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
	for k, want := range map[string]string{"alas_token": "sample-token", "push_onepush_config": "sample-push"} {
		v := s.Setting(k, "")
		if clear, e := s.Unseal(v[:3], v); e != nil || clear != want {
			t.Fatal("rotation lost a setting", k)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte("ALAS_GYRE_TOKEN=sample-legacy\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if status, err := s.rotationStatus(); err == nil || status["legacy_env_token_present"] != true || status["ok"] != false {
		t.Fatal(status)
	}
	if s.RotateCredentials() == nil {
		t.Fatal("pending legacy token ignored")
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
