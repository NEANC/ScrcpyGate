package api

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestRDSExternalBridge(t *testing.T) {
	// Keep the path below the Unix socket pathname limit even with long test names.
	dir, err := os.MkdirTemp("", "rdc-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	t.Setenv("SG_RDC_DIR", dir)
	s, db := fixture(t)
	s.rds.helper = filepath.Join(dir, "missing-helper")
	sid, key := adminSession(t, s)
	invoke := func(action string) M {
		t.Helper()
		method, data := "GET", ""
		if action != "" {
			method, data = "PUT", `{"action":"`+action+`"}`
		}
		w := call(s, method, rdsPath, data, sid, key)
		var m M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil || m["external"] == nil || m["externalAvailable"] == nil {
			t.Fatalf("action %q got %d %s", action, w.Code, w.Body)
		}
		return m
	}
	wait := func(want string, available bool) {
		t.Helper()
		end := time.Now().Add(5 * time.Second)
		for {
			m := invoke("")
			if m["state"] == want && m["externalAvailable"] == available && m["external"] == true {
				return
			}
			if time.Now().After(end) {
				t.Fatalf("want %s, got %v", want, m)
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	if m := invoke(""); m["external"] != false || m["externalAvailable"] != false {
		t.Fatal(m)
	}
	if w := call(s, "PUT", rdsPath, `{"action":"external","code":"ignored"}`, sid, key); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if m := invoke("external"); m["configured"] != false || m["enabled"] != true || m["external"] != true || m["state"] != "waiting" {
		t.Fatal(m)
	}
	marker := filepath.Join(dir, "active")
	socket := filepath.Join(dir, "gate.sock")
	if _, err := os.Lstat(socket); !os.IsNotExist(err) {
		t.Fatal("listening before marker appeared")
	}
	if err := os.WriteFile(socket, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(marker, nil, 0600); err != nil {
		t.Fatal(err)
	}
	wait("error", true)
	if data, err := os.ReadFile(socket); err != nil || string(data) != "keep" {
		t.Fatal("overwrote non-socket file")
	}
	if err := os.Remove(socket); err != nil {
		t.Fatal(err)
	}
	wait("external", true)
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
	defer client.CloseIdleConnections()
	const origin = "http://127.54.43.32:55321"
	for _, tc := range []struct {
		path, header string
		status       int
	}{
		{"/api/access-status?client=probe", "", 200}, {"/login", "", 404}, {"/api/me", "", 401}, {"/api/access-status", "X-Forwarded-For", 403},
	} {
		req, _ := http.NewRequest("GET", origin+tc.path, nil)
		req.Header.Set("Origin", origin)
		if tc.header != "" {
			req.Header.Set(tc.header, "127.0.0.1")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != tc.status || tc.status == 200 && resp.Header.Get("X-SG-Gate") != "1" {
			t.Fatal(tc.path, resp.StatusCode)
		}
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	wait("waiting", false)
	if _, err := os.Lstat(socket); !os.IsNotExist(err) {
		t.Fatal("socket retained after service stopped")
	}
	if err := os.WriteFile(marker, nil, 0600); err != nil {
		t.Fatal(err)
	}
	invoke("restart")
	wait("external", true)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, origin+"/ws/events", &websocket.DialOptions{HTTPClient: client, HTTPHeader: http.Header{"Cookie": {"wsid=" + sid}, "Origin": {origin}}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if _, _, err := ws.Read(ctx); err != nil {
		t.Fatal(err)
	}
	if m := invoke("disable"); m["enabled"] != false || m["external"] != true || m["state"] != "disabled" {
		t.Fatal(m)
	}
	if _, _, err := ws.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatal("disable left external websocket active")
	}
	if _, err := os.Lstat(socket); !os.IsNotExist(err) {
		t.Fatal("socket retained after disable")
	}
	if err := db.Save(map[string]string{"rds_invite": "d1:unreadable"}); err != nil {
		t.Fatal(err)
	}
	invoke("external")
	wait("external", true)
	if db.Setting("rds_invite", "") != "d1:unreadable" {
		t.Fatal("internal key overwritten")
	}
	s.Close()
	again, err := New(db, s.cfg, s.events, s.root)
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	s = again
	wait("external", true)
	if m := invoke("clear"); m["external"] != false || m["enabled"] != false || m["configured"] != false || db.Setting("rds_invite", "") != "" {
		t.Fatal(m)
	}
	if _, err := os.Lstat(socket); !os.IsNotExist(err) {
		t.Fatal("socket retained after clear")
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatal("host service marker removed")
	}
}

func TestRDSExternalSwitch(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("SG_RDC_DIR", dir)
	t.Setenv("ALAS_TOKEN_ENCRYPTION_KEY", strings.Repeat("27", 32))
	s, db := fixture(t)
	admin, csrf := adminSession(t, s)
	s.rds.address = "127.0.0.1:0"
	s.rds.helper = filepath.Join(dir, "missing-helper")
	raw, err := s.sealRDS(rdsCredential{Code: "RDS2.syntheticDevice"})
	if err != nil || db.Save(map[string]string{"rds_invite": raw}) != nil {
		t.Fatal("save failed")
	}
	for _, tc := range []struct {
		action, state string
		external      bool
	}{
		{"external", "waiting", true}, {"enable", "error", false}, {"external", "waiting", true}, {"disable", "disabled", true},
	} {
		w := call(s, "PUT", rdsPath, `{"action":"`+tc.action+`"}`, admin, csrf)
		var m M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil || m["state"] != tc.state || m["external"] != tc.external || m["configured"] != true || db.Setting("rds_invite", "") != raw {
			t.Fatal(tc.action, w.Code, w.Body)
		}
	}
}

func TestRDSAdapterHeartbeat(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "active")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	c := rdsClient{rdcDir: dir}
	for _, offset := range []time.Duration{-time.Minute, time.Hour} {
		stamp := time.Now().Add(offset)
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
		if _, ok := c.externalEndpoint(); ok {
			t.Fatal("accepted a stale or future adapter heartbeat")
		}
	}
}
