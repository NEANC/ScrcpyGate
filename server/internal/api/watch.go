package api

import (
	"context"
	"database/sql"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"log/slog"
	"math"
	"time"
)

type watchActivity struct {
	started, input, hidden, blur, returned, renewed time.Time
	paused                                          time.Duration
}

// interval converts the typed values produced by viewerPolicy.
func interval(p M, key string, unit time.Duration) time.Duration {
	n, _ := p[key].(int)
	return time.Duration(n) * unit
}

// update uses local monotonic time. Reported ages can only bring a deadline forward.
func (a *watchActivity) update(m mediaMessage, now time.Time, p M) {
	since := func(ms int64) time.Time { return now.Add(-time.Duration(max(0, min(ms, 86400000))) * time.Millisecond) }
	if m.Active {
		a.input = now
	}
	if t := since(m.IdleMs); t.Before(a.input) {
		a.input = t
	}
	if !m.Hidden {
		a.hidden = time.Time{}
	} else if a.hidden.IsZero() {
		a.hidden = since(m.HiddenMs)
	}
	if !m.Hidden && !m.Blur {
		if !a.blur.IsZero() {
			a.paused += max(0, now.Sub(a.blur))
			a.returned = now
			a.blur = time.Time{}
		}
		return
	}
	if a.blur.IsZero() {
		a.blur = since(m.BlurMs)
		if !a.returned.IsZero() && a.blur.Sub(a.returned) >= interval(p, "viewer_focus_reset_seconds", time.Second) {
			a.paused = 0
		}
		a.returned = time.Time{}
	}
	if p["viewer_focus_enabled"] == true {
		a.paused = max(a.paused, a.blur.Sub(since(m.AwayMs)))
	}
}

// deadline applies the optional absolute limit only in legacy idle mode.
func (a *watchActivity) deadline(p M) time.Time {
	span := interval(p, "max_session_minutes", time.Minute)
	if span <= 0 || p["viewer_focus_enabled"] == true {
		return time.Time{}
	}
	if p["viewer_control_renew_enabled"] == true && !a.renewed.IsZero() {
		return a.renewed.Add(span)
	}
	return a.started.Add(span)
}

// remaining returns zero only when the session has no duration limit.
func (a *watchActivity) remaining(p M, now time.Time) int {
	if d := a.deadline(p); !d.IsZero() {
		return max(1, int(math.Ceil(d.Sub(now).Seconds())))
	}
	return 0
}

// expired keeps focus mode and legacy hidden, blur and idle timers mutually exclusive.
func (a *watchActivity) expired(p M, grid bool, now time.Time) string {
	if p["viewer_focus_enabled"] == true {
		timeout := interval(p, "viewer_focus_grace_seconds", time.Second) + interval(p, "viewer_focus_timeout_seconds", time.Second)
		if !a.blur.IsZero() && now.Sub(a.blur)+a.paused >= timeout {
			if !a.hidden.IsZero() {
				return "viewer_hidden"
			}
			return "viewer_blur"
		}
		return ""
	}
	if d := a.deadline(p); !d.IsZero() && !now.Before(d) {
		return "session_limit"
	}
	var earliest time.Time
	reason := ""
	check := func(mode string, start time.Time, delay time.Duration) {
		end := start.Add(delay)
		if !start.IsZero() && !now.Before(end) && (earliest.IsZero() || end.Before(earliest)) {
			earliest = end
			reason = "viewer_" + mode
		}
	}
	if p["viewer_hidden_stop_enabled"] == true {
		check("hidden", a.hidden, interval(p, "viewer_hidden_stop_minutes", time.Minute))
	}
	if p["viewer_blur_stop_enabled"] == true {
		check("blur", a.blur, interval(p, "viewer_blur_stop_minutes", time.Minute))
	}
	if d := interval(p, "viewer_idle_minutes", time.Minute); d > 0 && (!grid || p["viewer_grid_idle_enabled"] == true) {
		check("idle", a.input, d)
	}
	return reason
}

// repairWatches bounds unfinished rows from a previous serving process.
func (s *Server) repairWatches() error {
	now := time.Now().UnixMilli()
	_, e := s.db.Exec(`UPDATE viewer_watch_sessions SET ended_at_ms=?,duration_ms=max(0,?-started_at_ms),end_reason='process_restart' WHERE ended_at_ms IS NULL`, now, now)
	return e
}

// pruneWatches never expires an active viewer.
func (s *Server) pruneWatches(now time.Time) {
	if days := s.cfg.Int("VIEWER_WATCH_RETENTION_DAYS", 180); days > 0 {
		if _, e := s.db.Exec("DELETE FROM viewer_watch_sessions WHERE ended_at_ms<?", now.AddDate(0, 0, -days).UnixMilli()); e != nil {
			slog.Warn("watch history cleanup failed")
		}
	}
}

// watch keeps history identifiers independent of the live viewer credentials.
func (s *Server) watch(user, device string) func(string) {
	id := storage.Token(18)
	_, e := s.db.Exec("INSERT INTO viewer_watch_sessions(id,username,device_id,started_at_ms) VALUES(?,?,?,?)", id, user, device, time.Now().UnixMilli())
	if e != nil {
		slog.Warn("watch history start failed")
	}
	return func(reason string) {
		if e != nil {
			return
		}
		now := time.Now().UnixMilli()
		if _, err := s.db.Exec("UPDATE viewer_watch_sessions SET ended_at_ms=?,duration_ms=max(0,?-started_at_ms),end_reason=? WHERE id=? AND ended_at_ms IS NULL", now, now, reason, id); err != nil {
			slog.Warn("watch history update failed")
		}
	}
}

// watchHistory uses a single snapshot and never returns the internal device ID.
func (s *Server) watchHistory(users []M) error {
	tx, e := s.db.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
	if e != nil {
		return e
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	stats, e := storage.Rows(tx, `SELECT u.username,count(w.id) session_count,
 sum(CASE WHEN w.id IS NULL THEN 0 WHEN ended_at_ms IS NULL THEN max(0,?-started_at_ms) ELSE max(0,duration_ms) END) total_duration_ms,
 max(started_at_ms) last_started_at_ms,max(ended_at_ms) last_ended_at_ms,max(coalesce(ended_at_ms,started_at_ms)) last_watched_at_ms,
 sum(w.id IS NOT NULL AND ended_at_ms IS NULL) active_sessions FROM users u LEFT JOIN viewer_watch_sessions w USING(username) GROUP BY u.username`, now)
	if e != nil {
		return e
	}
	byUser := map[any]M{}
	for _, row := range stats {
		byUser[row["username"]] = row
		delete(row, "username")
	}
	for _, user := range users {
		rows, e := storage.Rows(tx, `SELECT w.id,coalesce(nullif(d.name,''),'未知设备') device_name,started_at_ms,ended_at_ms,
  CASE WHEN ended_at_ms IS NULL THEN max(0,?-started_at_ms) ELSE duration_ms END duration_ms,nullif(end_reason,'') end_reason
  FROM viewer_watch_sessions w LEFT JOIN devices d ON w.device_id=d.id WHERE w.username=? ORDER BY started_at_ms DESC,w.id DESC LIMIT 10`, now, user["username"])
		if e != nil {
			return e
		}
		for _, row := range rows {
			row["active"] = row["ended_at_ms"] == nil
		}
		user["watch_stats"], user["watch_history"] = byUser[user["username"]], rows
	}
	return tx.Commit()
}
