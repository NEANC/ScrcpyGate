package api

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"testing"
)

// TestPackage protects the offline ZIP with both role and CSRF checks and verifies every checksum.
func TestPackage(t *testing.T) {
	s, db := fixture(t)
	const path = "/api/admin/alas/runtime-package"
	if e := db.Save(map[string]string{"alas_token": "never-package-credentials"}); e != nil {
		t.Fatal(e)
	}
	if w := call(s, "POST", path, "", "", ""); w.Code != 401 {
		t.Fatal("anonymous", w.Code)
	}
	sid, _, e := s.guard.Login(s.cfg, "admin", "demo-login-password", "ip", "", "", "", false)
	if e != nil {
		t.Fatal(e)
	}
	u, e := s.guard.Session(sid)
	if e != nil {
		t.Fatal(e)
	}
	if w := call(s, "POST", path, "", sid, ""); w.Code != 400 {
		t.Fatal("csrf", w.Code)
	}
	w := call(s, "POST", path, "{}", sid, u.CSRF)
	if w.Header().Get("Content-Length") != fmt.Sprint(w.Body.Len()) {
		t.Fatal("missing ZIP length")
	}
	if extra := call(s, "POST", path, strings.Repeat(" ", 65537), sid, u.CSRF); extra.Code != 413 {
		t.Fatal("excess input", extra.Code)
	}
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	z, e := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if e != nil {
		t.Fatal(e)
	}
	files := map[string]string{}
	for _, f := range z.File {
		r, e := f.Open()
		if e != nil {
			t.Fatal(e)
		}
		b, e := io.ReadAll(r)
		r.Close()
		if e != nil || strings.Contains(string(b), "never-package-credentials") {
			t.Fatal(f.Name, e)
		}
		files[f.Name] = string(b)
	}
	var manifest struct {
		Version string
		SHA256  map[string]string
	}
	if e = json.Unmarshal([]byte(files["manifest.json"]), &manifest); e != nil || manifest.Version == "" {
		t.Fatal(e)
	}
	if len(files) != 8 || len(manifest.SHA256) != 7 {
		t.Fatal("unexpected package contents", len(files))
	}
	for _, name := range []string{"start.cmd", "start.sh", "overlay/sitecustomize.py", "overlay/scrcpygate_runtime.py", "launcher.py", "README.md", "compose.override.yaml"} {
		if files[name] == "" || manifest.SHA256[name] != fmt.Sprintf("%x", sha256.Sum256([]byte(files[name]))) {
			t.Fatal(name)
		}
	}
	if _, e = db.Exec("UPDATE users SET role='user' WHERE username='admin'"); e != nil {
		t.Fatal(e)
	}
	if w = call(s, "POST", path, "", sid, u.CSRF); w.Code != 403 {
		t.Fatal("non-admin", w.Code)
	}
}
