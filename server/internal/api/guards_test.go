package api

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// TestDeferredGuards checks grace cancellation, opt-in, co-runners and renewal during a status lookup.
func TestDeferredGuards(t *testing.T) {
	s, db := fixture(t)
	if e := db.Provision(); e != nil {
		t.Fatal(e)
	}
	sid, key := addViewer(t, s)
	sql := func(q string) {
		t.Helper()
		if _, e := db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	sql(`INSERT INTO devices(id,name,address,created_at) VALUES ('d','Demo','device','today');
 INSERT INTO user_devices(username,device_id,can_view,can_control) VALUES('viewer','d',1,0);
 INSERT INTO user_alas_configs(username,config_name,config_key,device_id,can_run,updated_at) VALUES ('viewer','Demo','demo','d',1,0);`)
	var restarts, stops atomic.Int32
	var running, renew atomic.Bool
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" {
			switch r.URL.Path {
			case "/api/gyre/restart":
				restarts.Add(1)
			case "/api/gyre/stop":
				stops.Add(1)
			default:
				t.Error("operation", r.URL)
			}
		}
		if renew.Swap(false) {
			if _, e := db.Exec("UPDATE users SET expires_at=NULL WHERE username='viewer'"); e != nil {
				t.Error(e)
			}
		}
		state := "idle"
		if running.Load() {
			state = "running"
		}
		fmt.Fprintf(w, `{"ok":true,"config":"Demo","status":%q}`, state)
	}))
	defer up.Close()
	token, e := db.Seal("v1:", "demo-value")
	if e != nil {
		t.Fatal(e)
	}
	if e = db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL, "alas_token": token}); e != nil {
		t.Fatal(e)
	}
	if w := call(s, "PUT", "/api/alas/exit-guard", `{"enabled":true}`, sid, key); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	ctx := context.Background()
	p := &page{user: "viewer", revoked: make(chan struct{})}
	now := time.Now()
	s.live.register(p)
	s.live.unregister(p)
	s.runExits(ctx, now.Add(time.Second))
	s.live.register(p)
	s.runExits(ctx, now.Add(2*time.Minute))
	if restarts.Load() != 0 {
		t.Fatal("reconnect ignored")
	}
	s.live.unregister(p)
	s.runExits(ctx, now.Add(3*time.Minute))
	s.live.register(p)
	s.live.unregister(p)
	s.runExits(ctx, now.Add(4*time.Minute))
	if restarts.Load() != 1 {
		t.Fatal("grace or cooldown", restarts.Load())
	}
	running.Store(true)
	sql("UPDATE users SET expires_at=1 WHERE username='viewer'")
	s.enforceExpiry(ctx)
	sql(`UPDATE settings SET value='true' WHERE key='stop_alas_on_expiry';
 INSERT INTO user_alas_configs(username,config_name,config_key,device_id,can_run,updated_at) VALUES ('admin','Demo','demo','d',1,0);`)
	s.enforceExpiry(ctx)
	sql("DELETE FROM user_alas_configs WHERE username='admin'")
	renew.Store(true)
	s.enforceExpiry(ctx)
	if stops.Load() != 0 {
		t.Fatal("unexpected automatic stop")
	}
	sql("UPDATE users SET expires_at=2 WHERE username='viewer'")
	s.enforceExpiry(ctx)
	if stops.Load() != 1 {
		t.Fatal("expiry not enforced")
	}
}
