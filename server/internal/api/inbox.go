package api

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"
)

// notice stores only a structured, recipient-specific event and keeps the latest 100.
func (s *Server) notice(name, kind, severity, link, dedupe string, data M) {
	tx, e := s.db.Begin()
	if e != nil {
		return
	}
	defer tx.Rollback()
	if insertNotice(tx, name, kind, severity, link, dedupe, data) == nil {
		tx.Commit()
	}
}

// insertNotice keeps the inbox limit inside the caller's transaction.
func insertNotice(tx *sql.Tx, name, kind, severity, link, dedupe string, data M) error {
	payload, e := json.Marshal(data)
	if e != nil {
		return e
	}
	res, e := tx.Exec("INSERT OR IGNORE INTO user_notifications(username,kind,severity,data_json,href,dedupe_key,created_at) VALUES(?,?,?,?,?,?,unixepoch())", name, kind, severity, string(payload), link, dedupe)
	if e != nil {
		return e
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil
	}
	_, e = tx.Exec("DELETE FROM user_notifications WHERE username=? AND id IN (SELECT id FROM user_notifications WHERE username=? ORDER BY id DESC LIMIT -1 OFFSET 100)", name, name)
	return e
}

// expiryNotice derives one reminder per state and expiration deadline on the next inbox read.
func (s *Server) expiryNotice(u *request) {
	if u.Expires == nil {
		return
	}
	left := *u.Expires - time.Now().Unix()
	days, e := strconv.Atoi(s.db.Setting("expiry_reminder_days", "7"))
	if e != nil || days < 0 || days > 365 {
		days = 7
	}
	if left > int64(days*86400) {
		return
	}
	kind, severity, link := "account_expiring", "warning", "/"
	if left <= 0 {
		kind = "account_expired"
		severity = "error"
	}
	if u.Role == "admin" {
		link = "/users"
	}
	s.notice(u.Name, kind, severity, link, fmt.Sprintf("%s:%d", kind, *u.Expires), M{"expires_at": *u.Expires, "remaining_seconds": max(0, left)})
}

// inbox scopes every read and update to the current account, including bulk actions.
func (s *Server) inbox(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	result := M{"ok": true}
	if r.Method == "POST" {
		var m struct {
			IDs     []int64 `json:"ids"`
			All     bool    `json:"all"`
			MarkAll bool    `json:"mark_all"`
		}
		if !body(w, r, &m) {
			return
		}
		all := m.All || m.MarkAll
		if !all && len(m.IDs) == 0 {
			fail(w, 400, "select notifications")
			return
		}
		ids, _ := json.Marshal(m.IDs)
		res, e := s.db.Exec("UPDATE user_notifications SET read_at=unixepoch() WHERE username=? AND read_at IS NULL AND (? OR id IN (SELECT value FROM json_each(?)))", u.Name, all, string(ids))
		if e != nil {
			fail(w, 503, "notification update failed")
			return
		}
		result["marked"], _ = res.RowsAffected()
	} else {
		s.expiryNotice(u)
		limit, e := strconv.Atoi(r.URL.Query().Get("limit"))
		if e != nil {
			limit = 20
		}
		limit = min(100, max(1, limit))
		rows, e := s.db.Query("SELECT id,kind,severity,data_json,href,created_at,read_at IS NOT NULL FROM user_notifications WHERE username=? ORDER BY created_at DESC,id DESC LIMIT ?", u.Name, limit)
		if e != nil {
			fail(w, 503, "inbox unavailable")
			return
		}
		defer rows.Close()
		items := []M{}
		for rows.Next() {
			var id, created int64
			var kind, severity, raw, link string
			var read bool
			if rows.Scan(&id, &kind, &severity, &raw, &link, &created, &read) != nil {
				fail(w, 503, "inbox unavailable")
				return
			}
			data := M{}
			json.Unmarshal([]byte(raw), &data)
			items = append(items, M{"id": id, "kind": kind, "severity": severity, "data": data, "href": link, "created_at": created, "read": read})
		}
		if rows.Err() != nil {
			fail(w, 503, "inbox unavailable")
			return
		}
		result["items"] = items
		result["limit"] = limit
	}
	var total, unread int
	if s.db.QueryRow("SELECT count(*),count(*)-count(read_at) FROM user_notifications WHERE username=?", u.Name).Scan(&total, &unread) != nil {
		fail(w, 503, "inbox unavailable")
		return
	}
	result["total"] = total
	result["unread"] = unread
	reply(w, 200, result)
}
