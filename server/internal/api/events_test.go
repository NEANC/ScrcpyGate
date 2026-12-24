package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestRevokeSockets exercises a real browser-style upgrade, session isolation and prompt revocation.
func TestRevokeSockets(t *testing.T) {
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	sid, csrf := addViewer(t, s)
	const sessions = "/api/security/sessions"
	if _, e := db.Exec("UPDATE sessions SET idle_expires_at=unixepoch()+90,expires_at=unixepoch()+90,absolute_expires_at=unixepoch()+1200 WHERE username='viewer'"); e != nil {
		t.Fatal(e)
	}
	w := call(s, "GET", sessions, "", sid, "")
	if w.Code != 200 || strings.Contains(w.Body.String(), sid) || strings.Contains(w.Body.String(), "admin") || !strings.Contains(w.Body.String(), storage.Digest(sid)) {
		t.Fatal(w.Code, w.Body)
	}
	var bounded bool
	if e := db.QueryRow("SELECT idle_expires_at=absolute_expires_at AND expires_at=absolute_expires_at FROM sessions WHERE username='viewer'").Scan(&bounded); e != nil || !bounded {
		t.Fatal("successful HTTP activity did not renew the idle deadline", e)
	}
	if w = call(s, "DELETE", sessions+"/"+storage.Digest(admin), "", sid, csrf); w.Code != 404 {
		t.Fatal("isolation", w.Code)
	}
	server := httptest.NewServer(s)
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	conn, _, e := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws/events", &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {"wsid=" + sid}, "Origin": {server.URL}}})
	if e != nil {
		t.Fatal(e)
	}
	defer conn.CloseNow()
	var m M
	if e = wsjson.Read(ctx, conn, &m); e != nil || m["type"] != "hello" || m["username"] != "viewer" {
		t.Fatal(e, m)
	}
	if w = call(s, "DELETE", "/api/admin/login-sessions/"+storage.Digest(sid), "", admin, key); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	if _, _, e = conn.Read(ctx); websocket.CloseStatus(e) != 4403 {
		t.Fatalf("expected revocation, got %v", e)
	}
	if w = call(s, "GET", sessions, "", sid, ""); w.Code != 401 {
		t.Fatal("remained signed in")
	}
	other, _, e := s.guard.Login(s.cfg, "admin", "demo-login-password", "other", "", "", "", false)
	if e != nil || other == "" {
		t.Fatal(e)
	}
	if w = call(s, "POST", sessions+"/revoke-others", `{"current_password":"demo-login-password"}`, admin, key); w.Code != 200 || !strings.Contains(w.Body.String(), `"removed":1`) {
		t.Fatal(w.Code, w.Body)
	}
}
