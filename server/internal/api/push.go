package api

import (
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/notification"
	"net/http"
	"strings"
)

// push only returns metadata, even immediately after saving secrets.
func (s *Server) push(w http.ResponseWriter, r *http.Request) {
	q := notification.Queue{DB: s.db, Root: s.root}
	if r.Method == "PUT" {
		var c notification.Config
		if !body(w, r, &c) {
			return
		}
		if e := q.Save(c); e != nil {
			if errors.Is(e, notification.ErrConfig) {
				fail(w, 400, "Invalid configuration")
			} else {
				fail(w, 503, "Notification configuration is unavailable")
			}
			return
		}
		current(r).action = "push_config_update"
	}
	v, e := q.Public()
	if e != nil {
		fail(w, 503, "Notification configuration is unavailable")
		return
	}
	reply(w, 200, v)
}

// pushTest delegates the single synthetic delivery to the same bounded worker.
func (s *Server) pushTest(w http.ResponseWriter, r *http.Request) {
	var v struct {
		QQ    string `json:"qq"`
		Event string `json:"event"`
	}
	if !body(w, r, &v) {
		return
	}
	q := notification.Queue{DB: s.db, Root: s.root}
	switch e := q.Test(r.Context(), current(r).Name, strings.TrimSpace(v.QQ), v.Event); e {
	case notification.ErrMissing:
		fail(w, 409, "Configure OnePush first")
	case notification.ErrConfig:
		fail(w, 400, "Invalid sample event or QQ number")
	case nil:
		current(r).action = "push_test"
		reply(w, 200, M{"ok": true})
	default:
		fail(w, 502, "Notification failed")
	}
}

// deliveries omits the private event keys and bodies from administrator diagnostics.
func (s *Server) deliveries(w http.ResponseWriter, r *http.Request) {
	rows, e := s.db.Query("SELECT username,event,state,attempts,created_at,next_attempt_at FROM push_deliveries ORDER BY id DESC LIMIT 20")
	if e != nil {
		fail(w, 503, "Delivery records unavailable")
		return
	}
	defer rows.Close()
	items := []M{}
	for rows.Next() {
		var name, event, state string
		var attempts, created, next int64
		if e = rows.Scan(&name, &event, &state, &attempts, &created, &next); e != nil {
			fail(w, 503, "Delivery records unavailable")
			return
		}
		items = append(items, M{"username": name, "event": event, "state": state, "attempts": attempts, "created_at": created, "next_attempt_at": next})
	}
	if rows.Err() != nil {
		fail(w, 503, "Delivery records unavailable")
		return
	}
	reply(w, 200, M{"items": items})
}
