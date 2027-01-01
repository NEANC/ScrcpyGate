package api

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const rdsPath = "/api/admin/settings/rds"

func TestRDSSettingsAccess(t *testing.T) {
	t.Setenv("SG_RDC_DIR", t.TempDir())
	s, _ := fixture(t)
	admin, csrf := adminSession(t, s)
	viewer, key := addViewer(t, s)
	for _, tc := range []struct {
		method, sid, key, body string
		want                   int
	}{
		{"GET", "", "", "", 401}, {"GET", viewer, key, "", 403},
		{"PUT", viewer, key, `{"action":"clear"}`, 403}, {"PUT", admin, "", `{"action":"clear"}`, 400},
		{"PUT", admin, csrf, `{"action":"disable","code":"unexpected"}`, 400},
		{"PUT", admin, csrf, `{"action":"enable","code":null}`, 400},
		{"PUT", admin, csrf, `{"action":"enable","code":"  "}`, 400},
		{"PUT", admin, csrf, `{"action":"enable","code":"` + strings.Repeat("a", 4097) + `"}`, 400},
		{"PUT", admin, csrf, `{"action":"enable","other":true}`, 400},
		{"PUT", admin, csrf, `{"action":"restart"}`, 400}, {"PUT", admin, csrf, `{"action":"enable"}`, 400},
	} {
		if w := call(s, tc.method, rdsPath, tc.body, tc.sid, tc.key); w.Code != tc.want {
			t.Fatalf("%s got %d want %d", tc.method, w.Code, tc.want)
		}
	}
	var m M
	w := call(s, "GET", rdsPath, "", admin, "")
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil || m["configured"] != false || m["enabled"] != false || m["state"] != "disabled" {
		t.Fatal("fresh installation", w.Code, w.Body)
	}
	if w := call(s, "GET", "/api/admin/settings", "", admin, ""); !strings.Contains(w.Body.String(), `"rdsSupported":true`) {
		t.Fatal("no capability flag")
	}
}

func TestRDSBoundary(t *testing.T) {
	t.Setenv("TRUST_PROXY", "true")
	t.Setenv("TRUSTED_PROXY_IPS", "127.0.0.1")
	t.Setenv("ALLOWED_ORIGINS", "https://allowed.example")
	s, db := fixture(t)
	admin, _ := adminSession(t, s)
	const host = "127.32.45.67:38277"
	serve := func(path string, modify func(*http.Request), want int) {
		t.Helper()
		r := httptest.NewRequest("GET", "http://"+host+path, nil)
		r.RemoteAddr = "127.0.0.1:49999"
		r.Header.Set("Origin", "http://"+host)
		if modify != nil {
			modify(r)
		}
		w := httptest.NewRecorder()
		s.serveRDS(w, r)
		if w.Code != want || strings.Contains(w.Header().Get("Content-Type"), "html") {
			t.Fatalf("%s: got %d want %d", path, w.Code, want)
		}
		if path == "/api/access-status?client=probe" && want == 200 && w.Header().Get("X-SG-Gate") != "1" {
			t.Fatal("missing RDS probe marker")
		}
		if want == 200 && !json.Valid(w.Body.Bytes()) {
			t.Fatalf("%s: expected JSON", path)
		}
	}
	const probe = "/api/access-status?client=probe"
	r := httptest.NewRequest("GET", "http://"+host+probe, nil)
	r.RemoteAddr = "127.0.0.1:49999"
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatal("regular listener accepted RDS Host")
	}
	if w := call(s, "GET", probe, "", "", ""); w.Header().Get("X-SG-Gate") != "" {
		t.Fatal("regular probe claims to be the RDS listener")
	}
	for _, path := range []string{"/", "/healthz", "/site", "/login", "/static/assets/index.js", webUIPath, webUIPath + "socket"} {
		serve(path, nil, 404)
	}
	serve(probe, nil, 200)
	serve(probe, func(r *http.Request) { r.RemoteAddr = "192.0.2.1:5678" }, 403)
	for _, h := range []string{"localhost:1234", "public.example:1234", "127.0.0.1:0", "127.0.0.1", "192.168.1.1:1234"} {
		serve(probe, func(r *http.Request) { r.Host = h; r.Header.Set("Origin", "http://"+h) }, 400)
	}
	for _, h := range []string{"Forwarded", "X-Forwarded-For", "X-Real-IP", "X-Forwarded-Port", "Via", "CF-Connecting-IP"} {
		serve(probe, func(r *http.Request) { r.Header.Set(h, "127.0.0.1") }, 403)
	}
	serve(probe, func(r *http.Request) { r.Header.Add("Origin", "http://"+host) }, 403)
	serve(probe, func(r *http.Request) { r.Header.Set("Origin", "https://allowed.example") }, 403)
	serve("/ws/events", func(r *http.Request) {
		r.Header.Set("Origin", "http://127.32.45.67:38278")
		r.Header.Set("Upgrade", "websocket")
	}, 403)
	serve("/api/me", nil, 401)
	serve(rdsPath, func(r *http.Request) { r.Method = "PUT"; r.AddCookie(&http.Cookie{Name: s.cookie, Value: admin}) }, 400)
	s.webDisabled.Store(true)
	serve(probe, nil, 200)
	serve("/api/me", func(r *http.Request) { r.AddCookie(&http.Cookie{Name: s.cookie, Value: admin}) }, 200)
	if _, err := db.Exec("INSERT INTO ip_bans(ip,created_ts,updated_ts,permanent,reason,actor) VALUES('127.0.0.1',1,1,1,'test','admin')"); err != nil {
		t.Fatal(err)
	}
	serve(probe, nil, 403)
}

func TestRDSLifecycle(t *testing.T) {
	t.Setenv("GATE_PRIVATE_TEST", "must-not-inherit")
	t.Setenv("ALAS_TOKEN_ENCRYPTION_KEY", strings.Repeat("17", 32))
	s, db := fixture(t)
	admin, csrf := adminSession(t, s)
	dir := t.TempDir()
	exe := filepath.Join(dir, "sg-rds.exe")
	if out, err := exec.Command("go", "build", "-o", exe, "./testdata/sg-rds.go").CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	again, err := New(db, s.cfg, s.events, s.root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(again.Close)
	for _, server := range []*Server{s, again} {
		server.rds.helper = exe
		server.rds.address = "127.0.0.1:0"
	}
	request := func(body string, want int) M {
		t.Helper()
		method := "GET"
		if body != "" {
			method = "PUT"
		}
		w := call(s, method, rdsPath, body, admin, csrf)
		var m M
		if w.Code != want || json.Unmarshal(w.Body.Bytes(), &m) != nil || strings.Contains(w.Body.String(), "rds_sample") || strings.Contains(w.Body.String(), "RDS2.syntheticDevice") {
			t.Fatalf("unexpected or unmasked RDS response (%d)", w.Code)
		}
		return m
	}
	wait := func(state string) M {
		t.Helper()
		end := time.Now().Add(8 * time.Second)
		for {
			m := request("", 200)
			if m["state"] == state {
				return m
			}
			if time.Now().After(end) {
				t.Fatalf("expected %s, got %v", state, m)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	stops := func(want int) {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(dir, "stopped"))
		dirs := strings.Split(strings.TrimSpace(string(b)), "\n")
		if err != nil || len(dirs) != want {
			t.Fatalf("want %d clean stdin EOFs, got %d (%v)", want, len(dirs), err)
		}
		for _, d := range dirs {
			if _, err := os.Stat(strings.TrimSpace(d)); !os.IsNotExist(err) {
				t.Fatal("worker directory retained")
			}
		}
	}
	request(`{"action":"enable","code":"rds_sample"}`, 200)
	wait("approval")
	if raw := db.Setting("rds_invite", ""); !strings.HasPrefix(raw, "d1:") || strings.Contains(raw, "rds_sample") || strings.Contains(raw, "RDS2.syntheticDevice") {
		t.Fatal("device code not sealed")
	}
	if w := call(s, "GET", "/api/admin/settings/export", "", admin, ""); w.Code != 200 || strings.Contains(w.Body.String(), "rds_invite") || strings.Contains(w.Body.String(), "rds_sample") || strings.Contains(w.Body.String(), "RDS2.syntheticDevice") {
		t.Fatal("unsafe export")
	}
	request(`{"action":"enable","code":"rds_sample"}`, 200)
	if m := request("", 200); m["state"] != "approval" {
		t.Fatal("repeated submission restarted enrollment")
	}
	if _, err := db.Exec(`CREATE TRIGGER deny_disable BEFORE UPDATE ON settings WHEN NEW.key='rds_enabled' AND NEW.value='false' BEGIN SELECT RAISE(ABORT,'test'); END`); err != nil {
		t.Fatal(err)
	}
	request(`{"action":"disable"}`, 503)
	if m := request("", 200); m["state"] != "approval" {
		t.Fatal("failed save interrupted the active connection")
	}
	if _, err := db.Exec("DROP TRIGGER deny_disable"); err != nil {
		t.Fatal(err)
	}
	request(`{"action":"enable","code":"invalid"}`, 400)
	wait("approval")
	request(`{"action":"restart"}`, 200)
	if m := wait("online"); m["enabled"] != true || m["name"] != "测试网关" || m["latencyMs"] != float64(12) || m["fingerprint"] != "1234" {
		t.Fatal(m)
	}
	stops(1)
	addr := s.rds.worker.listener.Addr().String()
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	req, _ := http.NewRequest("GET", "http://"+addr+"/api/access-status?client=probe", nil)
	req.Host = "127.33.44.55:40421"
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var probe struct {
		OK   bool
		Gate int
	}
	if json.NewDecoder(resp.Body).Decode(&probe) != nil || !probe.OK || probe.Gate != 1 {
		t.Fatal("invalid probe")
	}
	resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("X-SG-Gate") != "1" {
		t.Fatal("no marker on real listener")
	}
	ws, _, err := websocket.Dial(t.Context(), "ws://"+addr+"/ws/events", &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {"wsid=" + admin}, "Origin": {"http://" + addr}}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if _, _, err := ws.Read(t.Context()); err != nil {
		t.Fatal(err)
	}
	if m := request(`{"action":"disable"}`, 200); m["configured"] != true || m["enabled"] != false {
		t.Fatal(m)
	}
	stops(2)
	if conn, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		conn.Close()
		t.Fatal("listener stayed open")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if _, _, err := ws.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatal("socket did not close on disable", err)
	}
	request(`{"action":"enable","code":"rds_sample"}`, 200)
	wait("online")
	s.Close()
	stops(3)
	s = again
	s.restoreRDS()
	wait("online")
	if m := request(`{"action":"clear"}`, 200); m["configured"] != false || m["enabled"] != false || db.Setting("rds_invite", "") != "" {
		t.Fatal("clear failed")
	}
	stops(4)
	request(`{"action":"enable"}`, 400)
	request(`{"action":"enable","code":"RDS2.exit"}`, 200)
	wait("error")
}

func TestRDSJoinFormats(t *testing.T) {
	t.Setenv("ALAS_TOKEN_ENCRYPTION_KEY", strings.Repeat("27", 32))
	s, db := fixture(t)
	for _, code := range []string{"rds_sample", "RDS3.syntheticJoin"} {
		stored, err := s.sealRDS(rdsCredential{Code: code})
		if err != nil || db.Save(map[string]string{"rds_invite": stored}) != nil {
			t.Fatal("could not save join code")
		}
		s.readRDS(strings.NewReader(`{"state":"credential","code":"RDS2.syntheticDevice"}`+"\n"+`{"state":"waiting","message":"正在读取小组策略"}`), code, stored)
		if v := s.rds.status.Load(); v == nil || v.State != "waiting" {
			t.Fatalf("conversion failed for %s", code)
		}
		raw, err := db.Unseal("d1:", db.Setting("rds_invite", ""))
		if err != nil || !strings.Contains(raw, "RDS2.syntheticDevice") || strings.Contains(raw, code) {
			t.Fatal("credential missing or join code retained")
		}
		if err := db.Save(map[string]string{"rds_invite": ""}); err != nil {
			t.Fatal(err)
		}
		s.readRDS(strings.NewReader(`{"state":"credential","code":"RDS2.late"}`), code, stored)
		if db.Setting("rds_invite", "") != "" {
			t.Fatal("late approval restored forgotten credentials")
		}
	}
}
