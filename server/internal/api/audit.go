package api

import (
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/go-chi/chi/v5"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

const auditCategory = `CASE
 WHEN action IN ('login','login_success','logout','page_index','page_admin') THEN 'login'
 WHEN action IN ('login_failed','login_rate_limited','authentication','csrf_validation') THEN 'authfail'
 WHEN action GLOB 'user_*' OR action GLOB 'account_*' OR action GLOB 'password*' THEN 'acct'
 WHEN action GLOB 'permission*' THEN 'perm'
 WHEN action IN ('client_join','disconnect','player_reset') OR action GLOB 'viewer_watch_*' OR action GLOB 'device*' OR action GLOB 'adb*' OR action GLOB 'control*' OR action GLOB 'mirror*' OR action GLOB 'session*' THEN 'dev'
 WHEN action GLOB 'video*' OR action GLOB 'quality*' THEN 'quality'
 WHEN action GLOB 'alas*' THEN 'alas' ELSE 'admin' END`

// auditFilter uses constant SQL predicates and binds all user-provided values.
func auditFilter(q url.Values) (string, []any, bool) {
	where := " WHERE 1"
	var args []any
	for k, expr := range map[string]string{"before": "id<?", "from_ts": "ts>=?", "to_ts": "ts<=?"} {
		if raw := q.Get(k); raw != "" {
			n, e := strconv.ParseInt(raw, 10, 64)
			if e != nil || n < 0 {
				return "", nil, false
			}
			where += " AND " + expr
			args = append(args, n)
		}
	}
	for k, expr := range map[string]string{"category": auditCategory + "=?", "action": "action=?", "actor": "username=?", "severity": "severity=?", "outcome": "outcome=?", "request_id": "request_id=?", "source_ip": "instr(source_ip,?)>0", "target": "instr(target_id,?)>0", "keyword": "instr(lower(concat_ws(char(10),username,action,detail,reason,target_id,source_ip,request_id,event_id)),lower(?))>0"} {
		v := q.Get(k)
		if v == "" {
			continue
		}
		if len([]rune(v)) > 256 {
			return "", nil, false
		}
		if k == "actor" && v == "none" {
			where += " AND username IN ('','?','anonymous')"
			continue
		}
		if k == "outcome" && v == "fail" {
			where += " AND outcome IN ('failure','error')"
			continue
		}
		where += " AND " + expr
		args = append(args, v)
	}
	if d := q.Get("device_id"); d != "" {
		where += ` AND ((target_type='device' AND target_id=?) OR (target_type='device_viewer' AND instr(target_id,?||':')=1) OR json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.device_id')=?)`
		args = append(args, d, d, d)
	}
	return where, args, true
}

// auditSummary uses the full day, independently of the current result filters.
func auditSummary(tx *sql.Tx) (M, error) {
	const from = " FROM audit_log WHERE ts BETWEEN unixepoch()-86400 AND unixepoch()"
	rows, e := storage.Rows(tx, "SELECT count(*) total,coalesce(max(id),0) latest_id,coalesce(sum(outcome='denied' OR severity IN ('error','critical')),0) high_risk"+from)
	if e != nil {
		return nil, e
	}
	out := rows[0]
	for _, col := range []string{"outcome", "severity", "action"} {
		group := " GROUP BY " + col
		if col == "action" {
			group += " ORDER BY count DESC,action LIMIT 10"
		}
		items, e := storage.Rows(tx, "SELECT "+col+",count(*) count"+from+group)
		if e != nil {
			return nil, e
		}
		if col == "action" {
			out["top_actions"] = items
			continue
		}
		totals := M{}
		for _, row := range items {
			totals[row[col].(string)] = row["count"]
		}
		out["by_"+col] = totals
	}
	return out, nil
}

// csvCell prevents a spreadsheet from interpreting log fields as formulas.
func csvCell(v any) string {
	if v == nil {
		return ""
	}
	s := fmt.Sprint(v)
	if _, ok := v.(M); ok {
		raw, _ := json.Marshal(v)
		s = string(raw)
	}
	if x := strings.TrimSpace(s); len(x) > 0 && strings.ContainsRune("=+-@", rune(x[0])) {
		return "'" + s
	}
	return s
}

// writeCSV emits a UTF-8 BOM for the Windows spreadsheet import path.
func writeCSV(w http.ResponseWriter, cols []string, rows []M) {
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Write([]byte("\ufeff"))
	f := csv.NewWriter(w)
	defer f.Flush()
	if f.Write(cols) != nil {
		return
	}
	for _, row := range rows {
		record := make([]string, len(cols))
		for i, col := range cols {
			record[i] = csvCell(row[col])
		}
		if f.Write(record) != nil {
			return
		}
	}
}

// auditPage pins the count, cursor and selected events to one database revision.
func (s *Server) auditPage(w http.ResponseWriter, r *http.Request, limit int) {
	q := r.URL.Query()
	format := ""
	if r.Method == "POST" {
		var payload M
		if !body(w, r, &payload) {
			return
		}
		format, _ = payload["format"].(string)
		if format == "" {
			format = "csv"
		}
		if format != "csv" && format != "json" {
			fail(w, 400, "invalid export format")
			return
		}
		q = url.Values{}
		for k, v := range payload {
			if v != nil && k != "before" {
				q.Set(k, fmt.Sprint(v))
			}
		}
		const span = 31 * 86400
		end := time.Now().Unix()
		var e error
		if raw := q.Get("to_ts"); raw != "" {
			end, e = strconv.ParseInt(raw, 10, 64)
			if e != nil || end < 0 {
				fail(w, 400, "invalid end")
				return
			}
		}
		all := payload["all_time"] == true && q.Get("from_ts") == "" && q.Get("to_ts") == ""
		start := max(0, end-span)
		if all {
			start = 0
		} else if raw := q.Get("from_ts"); raw != "" {
			start, e = strconv.ParseInt(raw, 10, 64)
		}
		if e != nil || start < 0 || start > end || !all && end-start > span {
			fail(w, 400, "invalid export range")
			return
		}
		q.Set("from_ts", fmt.Sprint(start))
		q.Set("to_ts", fmt.Sprint(end))
		limit = 10000
		current(r).action = "audit_export"
	}
	where, args, ok := auditFilter(q)
	if !ok {
		fail(w, 422, "invalid filter")
		return
	}
	tx, e := s.db.BeginTx(r.Context(), &sql.TxOptions{ReadOnly: true})
	if e != nil {
		fail(w, 503, "audit unavailable")
		return
	}
	defer tx.Rollback()
	var total *int
	if format == "" && q.Get("before") == "" {
		if tx.QueryRow("SELECT count(*) FROM audit_log"+where, args...).Scan(&total) != nil {
			fail(w, 503, "audit unavailable")
			return
		}
	}
	rows, e := storage.Rows(tx, "SELECT * FROM audit_log"+where+" ORDER BY id DESC LIMIT ?", append(args, limit+1)...)
	if e != nil {
		fail(w, 503, "audit unavailable")
		return
	}
	var summary M
	if format == "" {
		summary, e = auditSummary(tx)
	}
	if e != nil || tx.Commit() != nil {
		fail(w, 503, "audit unavailable")
		return
	}
	var next any
	more := len(rows) > limit
	if more {
		if format != "" {
			fail(w, 413, "too many events")
			return
		}
		rows = rows[:limit]
		next = rows[limit-1]["id"]
	}
	slices.Reverse(rows)
	auditRows(rows)
	if format != "" {
		w.Header().Set("Content-Disposition", `attachment; filename="scrcpygate-audit.`+format+`"`)
		if format == "csv" {
			writeCSV(w, strings.Fields("ts event_id username actor_role action target_type target_id outcome reason severity request_id source_ip detail metadata"), rows)
		} else {
			reply(w, 200, M{"events": rows, "exported_count": len(rows), "truncated": false})
		}
		return
	}
	reply(w, 200, M{"logs": rows, "page": M{"total": total, "has_more": more, "next_cursor": next}, "summary": summary})
}

// auditRequest flushes queued writes before reading alerts, history or the integrity chain.
func (s *Server) auditRequest(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Audit-Consistent", strconv.FormatBool(s.events.Barrier(r.Context())))
	path := strings.TrimPrefix(r.URL.Path, "/api/admin/")
	limit := 100
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, e := strconv.Atoi(raw)
		if e != nil || n < 1 || n > 500 || path == "logs" && n > 200 {
			fail(w, 422, "invalid limit")
			return
		}
		limit = n
	}
	var out M
	var e error
	switch path {
	case "logs", "logs/export":
		s.auditPage(w, r, limit)
		return
	case "logs/integrity-check":
		current(r).action = "audit_integrity_check"
		out = audit.Verify(r.Context(), s.db)
	case "logs/facets":
		actors, err := storage.Rows(s.db, "SELECT username id,username FROM users UNION SELECT username,username FROM audit_log ORDER BY username LIMIT 500")
		if err != nil {
			fail(w, 503, "audit unavailable")
			return
		}
		var devices []M
		devices, e = storage.Rows(s.db, `SELECT id,name FROM devices UNION SELECT DISTINCT target_id,target_id FROM audit_log WHERE target_type='device' AND target_id NOT IN (SELECT id FROM devices) ORDER BY name LIMIT 500`)
		out = M{"actors": actors, "devices": devices}
	case "alerts":
		include, _ := strconv.ParseBool(r.URL.Query().Get("include_handled"))
		out, e = s.alertPage(limit, include)
	default:
		id := chi.URLParam(r, "event_id")
		var rows []M
		if r.Method == "POST" {
			rows, e = storage.Rows(s.db, "UPDATE audit_alerts SET handled_by=CASE WHEN handled_at IS NULL THEN ? ELSE handled_by END, handled_at=coalesce(handled_at,unixepoch()) WHERE event_id=? RETURNING *", current(r).Name, id)
			current(r).action = "alert_resolve"
		} else {
			col := "event_id"
			if _, err := strconv.ParseInt(id, 10, 64); err == nil {
				col = "id"
			}
			rows, e = storage.Rows(s.db, "SELECT * FROM audit_log WHERE "+col+"=?", id)
		}
		if e == nil {
			if len(rows) == 0 {
				fail(w, 404, "event not found")
				return
			}
			event := auditRows(rows)[0]
			out = M{"event": event}
			if r.Method == "POST" {
				var pending int
				e = s.db.QueryRow("SELECT count(*) FROM audit_alerts WHERE dashboard_visible=1 AND handled_at IS NULL").Scan(&pending)
				out = M{"ok": true, "alert": event, "pending_count": pending}
			}
		}
	}
	if e != nil {
		fail(w, 503, "audit unavailable")
		return
	}
	reply(w, 200, out)
}
