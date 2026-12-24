package api

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// TestWatchPolicy checks cumulative blur, focus reset and the optional absolute limit.
func TestWatchPolicy(t *testing.T) {
	at := time.Now()
	p := M{"viewer_focus_enabled": true, "viewer_focus_grace_seconds": 2, "viewer_focus_timeout_seconds": 8, "viewer_focus_reset_seconds": 5, "max_session_minutes": 1}
	a := watchActivity{input: at, started: at}
	a.update(mediaMessage{Hidden: true, BlurMs: 6000}, at, p)
	a.update(mediaMessage{}, at.Add(time.Second), p)
	a.update(mediaMessage{Blur: true}, at.Add(2*time.Second), p)
	if a.expired(p, false, at.Add(5*time.Second)) != "viewer_blur" {
		t.Fatal("brief focus reset timer")
	}
	a.update(mediaMessage{}, at.Add(6*time.Second), p)
	a.update(mediaMessage{Hidden: true}, at.Add(12*time.Second), p)
	if a.expired(p, false, at.Add(19*time.Second)) != "" {
		t.Fatal("real focus did not reset")
	}
	p["viewer_focus_enabled"] = false
	if a.expired(p, false, at.Add(time.Minute)) != "session_limit" {
		t.Fatal("absolute limit")
	}
}

// TestWatchHistory checks repair, anonymized history, and the user list totals.
func TestWatchHistory(t *testing.T) {
	s, db := fixture(t)
	sid, k := adminSession(t, s)
	if _, e := db.Exec(`INSERT INTO devices(id,name,address,created_at) VALUES('private-key','Test','usb','now')`); e != nil {
		t.Fatal(e)
	}
	end := s.watch("admin", "private-key")
	end("viewer_hidden")
	s.watch("admin", "private-key")
	if e := s.repairWatches(); e != nil {
		t.Fatal(e)
	}
	w := call(s, "GET", "/api/admin/users", "", sid, k)
	var result struct {
		Users []struct {
			Stats   M   `json:"watch_stats"`
			History []M `json:"watch_history"`
		} `json:"users"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || len(result.Users) != 1 || result.Users[0].Stats["session_count"] != float64(2) || len(result.Users[0].History) != 2 || strings.Contains(w.Body.String(), "private-key") || !strings.Contains(w.Body.String(), "process_restart") {
		t.Fatal(w.Body)
	}
}
