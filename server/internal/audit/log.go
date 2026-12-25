// Package audit appends access records and linked business events on a single writer.
package audit

import (
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"log/slog"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

type Event struct {
	Kind, Decision, Country                                                 string
	flush                                                                   chan struct{}
	User, Role, Action, Target, Reason, IP, Agent, Method, Route, RequestID string
	Status                                                                  int
	Duration                                                                int64
}
type Log struct {
	s        *storage.Store
	events   chan Event
	done     chan struct{}
	failures atomic.Uint64
}

// Start serializes audit writes and allows a graceful shutdown to drain pending events.
func Start(s *storage.Store) *Log {
	l := &Log{s: s, events: make(chan Event, 512), done: make(chan struct{})}
	go l.run()
	return l
}

// run waits for the last event before signalling completion.
func (l *Log) run() {
	defer close(l.done)
	for e := range l.events {
		if e.flush != nil {
			close(e.flush)
			continue
		}
		if err := l.append(e); err != nil {
			l.failures.Add(1)
			slog.Error("audit append", "error", err)
		}
	}
}

// Write applies backpressure instead of dropping security events.
func (l *Log) Write(e Event) { l.events <- e }

// Close is called after all handlers and workers exit.
func (l *Log) Close() { close(l.events); <-l.done }

// append advances the chain and writes its access record in a single immediate transaction.
func (l *Log) append(e Event) error {
	now := time.Now().Unix()
	tx, err := l.s.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if e.RequestID == "" {
		e.RequestID = storage.Token(16)
	}
	if e.Role == "" {
		e.Role = "anonymous"
	}
	var access bool
	if e.Route != "" || e.Kind != "" {
		if err = tx.QueryRow("SELECT coalesce((SELECT value FROM settings WHERE key='access_log_enabled'),'true')!='false'").Scan(&access); err != nil {
			return err
		}
	}
	if access {
		if e.Decision == "" {
			e.Decision = "allow"
		}
		if e.Kind == "" {
			e.Kind = "api"
			if e.Method == "WS" {
				e.Kind = "websocket"
			}
		}
		identity := e.Role
		if identity == "user" {
			identity = "account"
		}
		version := 4
		if strings.Contains(e.IP, ":") {
			version = 6
		}
		if _, err = tx.Exec(`INSERT INTO access_records(ts,source_ip,ip_version,identity,account,method,route_template,status,duration_ms,request_id,user_agent,decision,kind,country,path_sample) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, now, e.IP, version, identity, e.User, e.Method, e.Route, e.Status, e.Duration, e.RequestID, e.Agent, e.Decision, e.Kind, e.Country, e.Route); err != nil {
			return err
		}
		if _, err = tx.Exec(`INSERT INTO access_ip_summary(bucket_ts,source_ip,first_seen_ts,last_seen_ts,requests,errors_4xx,errors_5xx,denied_ban,denied_geo,observe_geo,country)
 VALUES(?,?,?,?,1,?,?,?,?,?,?) ON CONFLICT(bucket_ts,source_ip) DO UPDATE SET last_seen_ts=excluded.last_seen_ts, requests=requests+1,errors_4xx=errors_4xx+excluded.errors_4xx,errors_5xx=errors_5xx+excluded.errors_5xx,
 denied_ban=denied_ban+excluded.denied_ban,denied_geo=denied_geo+excluded.denied_geo,observe_geo=observe_geo+excluded.observe_geo,country=excluded.country`, now-now%3600, e.IP, now, now, e.Status/100 == 4, e.Status >= 500, e.Decision == "deny_ban", e.Decision == "deny_geo", e.Decision == "observe_geo", e.Country); err != nil {
			return err
		}
	}
	if e.Action == "" {
		return tx.Commit()
	}
	var prev string
	if err = tx.QueryRow("SELECT head_event_hash FROM audit_integrity_state WHERE singleton=1").Scan(&prev); err != nil {
		return err
	}
	outcome, severity := "success", "info"
	if e.Status >= 500 {
		outcome, severity = "failure", "error"
	} else if e.Status >= 400 {
		outcome, severity = "denied", "warning"
	}
	targetType := ""
	if e.Action == "http_operation" {
		targetType = "route"
	}
	id := storage.Token(18)
	metadata := "{}"
	if e.Method != "" {
		b, err := json.Marshal(map[string]any{"http_method": e.Method, "http_status_code": e.Status})
		if err != nil {
			return err
		}
		metadata = string(b)
	}
	payload := map[string]any{"event_id": id, "ts": now, "username": e.User, "actor_role": e.Role, "action": e.Action, "target_type": targetType, "target_id": e.Target, "outcome": outcome, "reason": e.Reason, "severity": severity, "request_id": e.RequestID, "source_ip": e.IP, "user_agent": e.Agent, "detail": "", "metadata_json": metadata, "schema_version": 2, "dedupe_key": ""}
	digest, err := eventHash(prev, payload)
	if err != nil {
		return err
	}
	result, err := tx.Exec(`INSERT INTO audit_log(event_id,ts,username,actor_role,action,target_type,target_id,outcome,reason,severity,request_id,source_ip,user_agent,metadata_json,schema_version,prev_hash,event_hash)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,2,?,?)`, id, now, e.User, e.Role, e.Action, targetType, e.Target, outcome, e.Reason, severity, e.RequestID, e.IP, e.Agent, metadata, prev, digest)
	if err != nil {
		return err
	}
	row, err := result.LastInsertId()
	if err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE audit_integrity_state SET head_event_id=?,head_event_hash=?,event_count=event_count+1,updated_at=? WHERE singleton=1", row, digest, now); err != nil {
		return err
	}
	if e.Status >= 400 && dashboardAlert(e) {
		if _, err = tx.Exec("INSERT INTO audit_alerts(event_id,audit_id,ts,username,actor_role,action,target_type,target_id,outcome,reason,severity,request_id,source_ip,metadata_json,summary,log_url) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", id, row, now, e.User, e.Role, e.Action, targetType, e.Target, outcome, e.Reason, severity, e.RequestID, e.IP, metadata, e.Reason, "/logs?event_id="+id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// dashboardAlert keeps routine denials and unknown routes searchable without paging the operator.
func dashboardAlert(e Event) bool {
	switch e.Action {
	case "authentication", "admin_access", "csrf_validation", "http_boundary":
		return false
	case "http_operation":
		return e.Status != 404 && e.Status != 405
	case "alas_embed_ws_denied":
		return e.Reason != "filtered"
	}
	return true
}

// Maintain only removes an expired prefix, retaining the boundary hash for legacy verification.
func Maintain(s *storage.Store, now time.Time) error {
	days, _ := strconv.Atoi(s.Setting("log_retention_days", "30"))
	access, _ := strconv.Atoi(s.Setting("access_retention_days", "7"))
	tx, e := s.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if _, e = tx.Exec("DELETE FROM sessions WHERE expires_at<=?; DELETE FROM login_pow_challenges WHERE expires<=?", now.Unix(), now.Unix()); e != nil {
		return e
	}
	if access > 0 {
		cutoff := now.AddDate(0, 0, -access).Unix()
		if _, e = tx.Exec("DELETE FROM access_records WHERE ts<?; DELETE FROM access_ip_summary WHERE last_seen_ts<?", cutoff, cutoff); e != nil {
			return e
		}
	}
	if _, e = tx.Exec("DELETE FROM access_records WHERE id<=(SELECT id FROM access_records ORDER BY id DESC LIMIT 1 OFFSET 200000)"); e != nil {
		return e
	}
	if days > 0 {
		var id int64
		var hash string
		e = tx.QueryRow("SELECT id,event_hash FROM audit_log WHERE id<COALESCE((SELECT min(id) FROM audit_log WHERE ts>=?),9223372036854775807) ORDER BY id DESC LIMIT 1", now.AddDate(0, 0, -days).Unix()).Scan(&id, &hash)
		if e != nil && !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		if id > 0 {
			res, e := tx.Exec(`UPDATE audit_integrity_state SET anchor_event_id=?,anchor_event_hash=?,event_count=event_count-(SELECT count(*) FROM audit_log WHERE id<=?),pruned_count=pruned_count+(SELECT count(*) FROM audit_log WHERE id<=?),updated_at=? WHERE singleton=1 AND event_count=(SELECT count(*) FROM audit_log)`, id, hash, id, id, now.Unix())
			if e != nil {
				return e
			}
			if n, e := res.RowsAffected(); e != nil || n != 1 {
				return errors.New("audit row count mismatch")
			}
			if _, e = tx.Exec("DELETE FROM audit_log WHERE id<=?;DELETE FROM audit_alerts WHERE audit_id<=?", id, id); e != nil {
				return e
			}
		}
	}
	if e = tx.Commit(); e != nil {
		return e
	}
	_, e = s.Exec("PRAGMA wal_checkpoint(PASSIVE)")
	return e
}
