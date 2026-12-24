package auth

import (
	"encoding/base64"
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// browser uses the actual inline solver, retaining the full signed challenge.
func browser(t *testing.T, ch any) string {
	t.Helper()
	data, e := json.Marshal(ch)
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command("node", "-e", `global.self=globalThis;require('./static/shared/pow-solver.js');const challenge=JSON.parse(require('fs').readFileSync(0,'utf8'));ScrcpyGatePow.solve(challenge).then(({solution})=>process.stdout.write(btoa(JSON.stringify({challenge,solution}))));`)
	cmd.Dir = filepath.Join("..", "..", "..")
	cmd.Stdin = strings.NewReader(string(data))
	out, e := cmd.CombinedOutput()
	if e != nil {
		t.Fatal(string(out), e)
	}
	return string(out)
}

// TestEnvelope verifies binding, browser interoperability, limits, strict decoding and single consumption.
func TestEnvelope(t *testing.T) {
	s, e := storage.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	t.Setenv("LOGIN_POW_PROVIDER", "removed")
	t.Setenv("LOGIN_CAPTCHA_BITS_BASE", "8")
	g, e := New(s)
	if e != nil {
		t.Fatal(e)
	}
	c, retry, e := g.Issue("127.0.0.1", "Demo", 1)
	if e != nil || retry != 0 || c.Parameters.Max != 127 || c.Provider != "builtin" {
		t.Fatal(c, retry, e)
	}
	if _, retry, e = g.Issue("127.0.0.1", "Demo", 1); e != nil || retry < 1 {
		t.Fatal("no cooldown")
	}
	proof := browser(t, c)
	if got := g.Verify(proof, "127.0.0.2", "Demo"); got != "challenge_binding_mismatch" {
		t.Fatal(got)
	}
	if got := g.Verify(proof, "127.0.0.1", "demo"); got != "challenge_binding_mismatch" {
		t.Fatal(got)
	}
	raw, _ := base64.StdEncoding.DecodeString(proof)
	for _, change := range [][2]string{{"builtin", "removed"}, {`"version":1`, `"version":1,"version":1`}, {`"purpose"`, `"Purpose"`}, {`"max_number":127`, `"max_number":128`}} {
		bad := strings.Replace(string(raw), change[0], change[1], 1)
		if g.Verify(base64.StdEncoding.EncodeToString([]byte(bad)), "127.0.0.1", "Demo") == "ok" {
			t.Fatal("accepted altered challenge")
		}
	}
	var successes atomic.Int32
	var group sync.WaitGroup
	for range 12 {
		group.Go(func() {
			if g.Verify(proof, "127.0.0.1", "Demo") == "ok" {
				successes.Add(1)
			}
		})
	}
	group.Wait()
	if successes.Load() != 1 || g.Verify(proof, "127.0.0.1", "Demo") != "challenge_reused" {
		t.Fatal(successes.Load())
	}
	c, _, e = g.Issue("ip", "Demo", 2)
	if e != nil || c.Parameters.Max != 511 {
		t.Fatal(e)
	}
	proof = browser(t, c)
	if _, e = s.Exec("UPDATE login_pow_challenges SET expires=? WHERE challenge_id=?", time.Now().Unix()-1, c.ID); e != nil {
		t.Fatal(e)
	}
	if got := g.Verify(proof, "ip", "Demo"); got != "challenge_expired" {
		t.Fatal(got)
	}
}

// TestPythonEnvelope verifies signatures and atomic consumption with the legacy application.
func TestPythonEnvelope(t *testing.T) {
	if os.Getenv("SG_PYTHON_INTEROP") != "1" {
		t.Skip("enable reference runtime")
	}
	dir := t.TempDir()
	t.Setenv("WEB_SCRCPY_DATA_DIR", dir)
	t.Setenv("LOGIN_CAPTCHA_BITS_BASE", "8")
	s, e := storage.Open(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	g, e := New(s)
	if e != nil {
		t.Fatal(e)
	}
	c, _, e := g.Issue("ip", "demo", 1)
	if e != nil {
		t.Fatal(e)
	}
	cmd := exec.Command("python", "-c", `from app import login_guard as g
import sys,json
assert g.verify_proof(sys.stdin.read(),"ip","demo")["ok"]
print(json.dumps(g.issue_challenge("ip","demo",1)))`)
	cmd.Dir = filepath.Join("..", "..", "..")
	cmd.Stdin = strings.NewReader(browser(t, c))
	out, e := cmd.CombinedOutput()
	if e != nil {
		t.Fatal(e, string(out))
	}
	if e = json.Unmarshal(out, &c); e != nil {
		t.Fatal(e, string(out))
	}
	if why := g.Verify(browser(t, c), "ip", "demo"); why != "ok" {
		t.Fatal(why)
	}
}

// TestGuard persists per-IP failures and keeps other accounts' failures on success.
func TestGuard(t *testing.T) {
	s, e := storage.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	g, e := New(s)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = g.Reserve("ip", "user"); e != nil {
		t.Fatal(e)
	}
	if !g.Status("ip", "").Required || !g.Status("other", "User").Required {
		t.Fatal("threshold")
	}
	if _, e = g.Reserve("ip", "admin"); e != nil {
		t.Fatal(e)
	}
	if e = g.Success("ip", "admin"); e != nil {
		t.Fatal(e)
	}
	g, e = New(s)
	if e != nil || g.Status("ip", "admin").Failures != 1 {
		t.Fatal("lost failures", e)
	}
	for range 2 {
		if _, e = g.Reserve("ip", "user"); e != nil {
			t.Fatal(e)
		}
	}
	if g.Status("ip", "user").Retry == 0 || g.Status("other", "user").Retry != 0 {
		t.Fatal("lockout")
	}
	if e = g.Save(map[string]any{"enabled": false}); e != nil || g.Status("ip", "user").Required {
		t.Fatal(e)
	}
}
