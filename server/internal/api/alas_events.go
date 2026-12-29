package api

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/notification"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
)

const relayPath = "/api/alas/notifications"

var errRelayDenied = errors.New("invalid ALAS relay")

// receiveALAS authenticates the native custom webhook without a browser session.
func (s *Server) receiveALAS(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	var p struct {
		Token   string `json:"token"`
		Title   string `json:"title"`
		Content string `json:"content"`
	}
	if !body(w, r, &p) {
		return
	}
	if len(p.Token) != 43 {
		fail(w, 403, "invalid ALAS relay")
		return
	}
	title := clip(strings.Join(strings.Fields(strings.ReplaceAll(p.Title, p.Token, "[redacted]")), " "), 160)
	content := clip(strings.Join(strings.Fields(strings.ReplaceAll(p.Content, p.Token, "[redacted]")), " "), 512)
	if title == "" || content == "" {
		fail(w, 400, "missing ALAS notification")
		return
	}
	err := s.alasAlert("", "alas_message", title, content, false, storage.Digest(p.Token))
	if errors.Is(err, errRelayDenied) {
		fail(w, 403, "invalid ALAS relay")
		return
	}
	if err != nil {
		fail(w, 503, "notification unavailable")
		return
	}
	reply(w, 200, M{"ok": true})
}

// alasAlert resolves the trusted instance and current recipients in the same transaction as delivery.
func (s *Server) alasAlert(name, kind, title, content string, failure bool, tokenHash string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if tokenHash != "" {
		err = tx.QueryRow(`SELECT json_extract(value,'$.name') FROM settings
 WHERE key GLOB 'alas_relay:*' AND json_extract(value,'$.token_hash')=?
 AND json_extract(value,'$.state')='active'
 AND json_extract(value,'$.base')=coalesce((SELECT value FROM settings WHERE key='alas_base_url'),?)
 AND (SELECT value FROM settings WHERE key='alas_relay_url')<>''
 AND (SELECT value FROM settings WHERE key='alas_enabled') IN ('true','1','on','yes')`, tokenHash, alas.DefaultURL).Scan(&name)
		if errors.Is(err, sql.ErrNoRows) {
			return errRelayDenied
		}
		if err != nil {
			return err
		}
		failure = strings.EqualFold(title, "Alas <"+name+"> crashed")
	}
	key := strings.ToLower(name)
	var device, address, id string
	err = tx.QueryRow(`SELECT d.name,d.address,d.id FROM devices d WHERE d.id IN (
 SELECT device_id FROM user_alas_configs WHERE config_key=? UNION SELECT device_id FROM device_alas_configs WHERE config_key=?
 ) ORDER BY d.id LIMIT 1`, key, key).Scan(&device, &address, &id)
	if err == nil {
		device = notification.Label(device, id, address)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if tokenHash != "" && id == "" {
		var bound bool
		if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM user_alas_configs WHERE config_key=?)", key).Scan(&bound); err != nil {
			return err
		}
		if !bound {
			return errRelayDenied
		}
	}
	rows, err := tx.Query(`SELECT username FROM users u WHERE enabled=1 AND must_change_password=0
 AND (expires_at IS NULL OR expires_at>unixepoch()) AND (role='admin' OR EXISTS(
 SELECT 1 FROM user_alas_configs b JOIN devices d ON d.id=b.device_id
 JOIN user_devices g ON g.username=b.username AND g.device_id=d.id
 WHERE b.config_key=? AND b.username=u.username AND d.enabled=1 AND g.can_view=1))`, key)
	if err != nil {
		return err
	}
	var recipients []string
	for rows.Next() {
		var user string
		if err = rows.Scan(&user); err != nil {
			rows.Close()
			return err
		}
		recipients = append(recipients, user)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	now := time.Now().Unix()
	dedupe := fmt.Sprintf("alas:%s:%d", storage.Digest(key+"\x00"+title+"\x00"+content), now/60)
	severity := "info"
	if failure {
		severity = "warning"
	}
	data := M{"config": name, "device": device, "title": title, "message": content}
	for _, user := range recipients {
		if err = insertNotice(tx, user, kind, severity, "/", dedupe, data); err != nil {
			return err
		}
	}
	if failure {
		message := name + " · " + content
		if device != "" {
			message = device + " · " + message
		}
		q := notification.Queue{DB: s.db, Root: s.root}
		if err = q.QueueALASError(tx, dedupe, device, message, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}
