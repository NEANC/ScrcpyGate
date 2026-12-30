package auth

import (
	"database/sql"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"strings"
	"time"
)

type Session struct {
	Name, Role, CSRF, Hash, IP, Created string
	MustChange, Reminder, Visible       bool
	Expires, Login                      *int64
}

// Active lets expired users see the renewal message but never run tasks.
func (u Session) Active() bool {
	return u.Name != "" && (u.Expires == nil || *u.Expires > time.Now().Unix())
}

// Public emits only account data intended for the current user.
func (u Session) Public() map[string]any {
	state := "permanent"
	var remaining any
	if u.Expires != nil {
		n := max(0, *u.Expires-time.Now().Unix())
		remaining = n
		state = "active"
		if n == 0 {
			state = "expired"
		} else if n <= 604800 {
			state = "expiring"
		}
	}
	return map[string]any{"username": u.Name, "created_at": u.Created, "role": u.Role, "is_admin": u.Role == "admin", "must_change_password": u.MustChange, "enabled": true, "alas_visible": u.Visible, "video_mode": "normal", "last_login_at": u.Login, "last_login_ip": u.IP, "password_reminder_pending": u.Reminder, "is_active": u.Active(), "expires_at": u.Expires, "remaining_seconds": remaining, "expiration_state": state}
}

// Session checks the user's current role and account state for each request.
func (g *Guard) Session(sid string) (Session, error) {
	if sid == "" {
		return Session{}, nil
	}
	return g.SessionHash(storage.Digest(sid))
}

// SessionHash validates an already-hashed primary login held in a server-side panel context.
func (g *Guard) SessionHash(sid string) (Session, error) {
	var u Session
	if sid == "" {
		return u, nil
	}
	e := g.db.QueryRow(`SELECT u.username,u.role,u.created_at,u.must_change_password,u.password_reminder_pending,u.alas_visible,u.expires_at,u.last_login_at,coalesce(u.last_login_ip,''),s.csrf_token,s.sid
 FROM sessions s JOIN users u USING(username) WHERE s.sid=? AND u.enabled=1 AND min(s.expires_at,s.idle_expires_at,s.absolute_expires_at)>unixepoch()`, sid).Scan(&u.Name, &u.Role, &u.Created, &u.MustChange, &u.Reminder, &u.Visible, &u.Expires, &u.Login, &u.IP, &u.CSRF, &u.Hash)
	if e == sql.ErrNoRows {
		return Session{}, nil
	}
	return u, e
}

// Login binds session creation to the exact password record authenticated before the transaction.
func (g *Guard) Login(c *config.Config, name, password, ip, agent, device, previous string, remember bool) (string, int, error) {
	var stored, role string
	var enabled bool
	e := g.db.QueryRow("SELECT password_hash,role,enabled FROM users WHERE username=?", name).Scan(&stored, &role, &enabled)
	if e != nil && e != sql.ErrNoRows {
		return "", 0, e
	}
	if !enabled || !storage.CheckPassword(password, stored) {
		return "", 0, nil
	}
	tx, e := g.db.Begin()
	if e != nil {
		return "", 0, e
	}
	defer tx.Rollback()
	res, e := tx.Exec("UPDATE users SET last_login_at=unixepoch(),last_login_ip=? WHERE username=? AND role=? AND enabled=1 AND password_hash=?", ip, name, role, stored)
	if e != nil {
		return "", 0, e
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return "", 0, nil
	}
	sid, age, e := issueSession(tx, c, name, role, ip, agent, device, previous, remember)
	if e != nil {
		return "", 0, e
	}
	return sid, age, tx.Commit()
}

// issueSession applies the same deadlines, CSRF generation and device limits to both sign-in methods.
func issueSession(tx *sql.Tx, c *config.Config, name, role, ip, agent, device, previous string, remember bool) (string, int, error) {
	now := time.Now().Unix()
	idle := int64(c.Int("SESSION_IDLE_HOURS", 12) * 3600)
	absolute := int64(c.Int("SESSION_MAX_DAYS", 7) * 86400)
	age := 0
	if remember && c.Bool("REMEMBER_ENABLED", true) {
		days := c.Int("REMEMBER_USER_DAYS", 30)
		if role == "admin" {
			days = c.Int("REMEMBER_ADMIN_DAYS", 7)
		}
		age = days * 86400
		idle = int64(age)
		absolute = idle
	}
	if min(idle, absolute) <= 0 {
		return "", 0, errors.New("invalid session lifetime")
	}
	sid := storage.Token(32)
	if previous != "" {
		if _, e := tx.Exec("DELETE FROM sessions WHERE sid=? AND username=?", storage.Digest(previous), name); e != nil {
			return "", 0, e
		}
	}
	if _, e := tx.Exec(`INSERT INTO sessions(sid,username,csrf_token,created_at,expires_at,idle_expires_at,absolute_expires_at,last_seen_at,client_ip,user_agent,device_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`, storage.Digest(sid), name, storage.Token(24), now, now+min(idle, absolute), now+idle, now+absolute, now, ip, agent, device); e != nil {
		return "", 0, e
	}
	if cap := c.Int("MAX_SESSIONS_PER_USER", 5); cap > 0 {
		if _, e := tx.Exec("DELETE FROM sessions WHERE username=? AND rowid NOT IN (SELECT rowid FROM sessions WHERE username=? ORDER BY created_at DESC,rowid DESC LIMIT ?)", name, name, cap); e != nil {
			return "", 0, e
		}
	}
	return sid, age, nil
}

// ValidPassword applies the same length and common-password rules to user and administrator writes.
func ValidPassword(name, next string, minimum int) bool {
	if minimum < 1 || minimum > 256 {
		minimum = 12
	}
	switch strings.ToLower(next) {
	case "admin", "admin123", "password", "password123", "123456", "12345678", "qwerty123":
		return false
	}
	return len([]rune(next)) >= minimum && !strings.EqualFold(next, name)
}

// Change verifies the current password, revokes other sessions and rotates the active cookie.
func (g *Guard) Change(u Session, current, next string, minimum int) (string, int64, error) {
	var old string
	if !ValidPassword(u.Name, next, minimum) || current == next {
		return "", 0, errors.New("invalid new password")
	}
	if e := g.db.QueryRow("SELECT password_hash FROM users WHERE username=?", u.Name).Scan(&old); e != nil || !storage.CheckPassword(current, old) {
		return "", 0, errors.New("invalid password")
	}
	hash := storage.HashPassword(next)
	tx, e := g.db.Begin()
	if e != nil {
		return "", 0, e
	}
	defer tx.Rollback()
	res, e := tx.Exec("UPDATE users SET password_hash=?,must_change_password=0,password_reminder_pending=0 WHERE username=? AND password_hash=?", hash, u.Name, old)
	if e != nil {
		return "", 0, e
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return "", 0, errors.New("account changed")
	}
	sid := storage.Token(32)
	res, e = tx.Exec("UPDATE sessions SET sid=? WHERE username=? AND sid=? AND expires_at>unixepoch()", storage.Digest(sid), u.Name, u.Hash)
	if e != nil {
		return "", 0, e
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return "", 0, errors.New("session revoked")
	}
	res, e = tx.Exec("DELETE FROM sessions WHERE username=? AND sid<>?", u.Name, storage.Digest(sid))
	if e != nil {
		return "", 0, e
	}
	n, _ := res.RowsAffected()
	return sid, n, tx.Commit()
}
