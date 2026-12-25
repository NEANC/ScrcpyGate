package api

import (
	"encoding/json"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/go-chi/chi/v5"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// accessRoutes exposes IP history and traffic records only under the administrator prefix.
func (s *Server) accessRoutes(r chi.Router) {
	r.Get("/api/admin/ip-bans", s.bans)
	r.Post("/api/admin/ip-bans", s.bans)
	r.Delete("/api/admin/ip-bans/{ip}", s.bans)
	r.Get("/api/admin/ip-bans/{ip}/events", s.bans)
	for _, k := range []string{"summary", "status", "hints", "records"} {
		r.Get("/api/admin/access/"+k, s.access)
	}
	r.Post("/api/admin/access/export", s.access)
}

// pageBounds rejects invalid or unbounded offset pagination.
func pageBounds(q url.Values) (int, int, bool) {
	limit, offset := 50, 0
	var e error
	if v := q.Get("limit"); v != "" {
		limit, e = strconv.Atoi(v)
		if e != nil {
			return 0, 0, false
		}
	}
	if v := q.Get("offset"); v != "" {
		offset, e = strconv.Atoi(v)
	}
	return limit, offset, e == nil && limit > 0 && limit <= 200 && offset >= 0 && offset <= 1000000
}

// revokeIP wakes all active channels for a newly blocked address.
func (h *hub) revokeIP(ip string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	closed := 0
	for p, live := range h.pages {
		if live && p.ip == ip {
			h.pages[p] = false
			close(p.revoked)
			closed++
		}
	}
	return closed
}

// bans changes enforcement and the durable event log using the same store transaction as the CLI.
func (s *Server) bans(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, offset, ok := pageBounds(q)
	if !ok {
		fail(w, 422, "invalid page")
		return
	}
	target := chi.URLParam(r, "ip")
	if target == "" && r.Method == "GET" {
		target = q.Get("ip")
	}
	var data struct {
		IP        string `json:"ip"`
		Preset    string `json:"preset"`
		Permanent bool   `json:"permanent"`
		Seconds   any    `json:"seconds"`
		Reason    string `json:"reason"`
		Confirm   bool   `json:"confirmSelfBan"`
	}
	if r.Method == "POST" {
		if !body(w, r, &data) {
			return
		}
		target = data.IP
	}
	if target != "" || r.Method != "GET" {
		addr, e := netip.ParseAddr(strings.TrimSpace(target))
		if e != nil || addr.Zone() != "" {
			w.Header().Set("X-Ban-Error", "invalid_ip")
			fail(w, 400, "invalid ip")
			return
		}
		target = addr.Unmap().String()
	}
	if strings.HasSuffix(r.URL.Path, "/events") {
		rows, e := storage.Rows(s.db, "SELECT id,ts,ip,action,actor,detail_json FROM ip_ban_events WHERE ip=? ORDER BY id DESC LIMIT ? OFFSET ?", target, limit+1, offset)
		if e != nil {
			fail(w, 503, "events unavailable")
			return
		}
		for _, row := range rows {
			var d M
			json.Unmarshal([]byte(row["detail_json"].(string)), &d)
			row["detail"] = d
			delete(row, "detail_json")
		}
		reply(w, 200, M{"items": rows[:min(limit, len(rows))], "has_more": len(rows) > limit, "offset": offset, "limit": limit})
		return
	}
	out := M{}
	u := current(r)
	if r.Method != "GET" {
		self := target == u.ip
		revoke := r.Method == "DELETE"
		if self && !revoke && !data.Confirm {
			w.Header().Set("X-Ban-Error", "self_ban_confirmation_required")
			reply(w, 409, M{"code": "self_ban_confirmation_required", "self_ban": true})
			return
		}
		preset := strings.TrimSpace(strings.ToLower(data.Preset))
		if data.Permanent && preset == "" {
			preset = "permanent"
		}
		n, _ := strconv.Atoi(fmt.Sprint(data.Seconds))
		if e := s.db.Ban(target, u.Name, clip(strings.TrimSpace(data.Reason), 200), preset, n, revoke); e != nil {
			if e.Error() == "not banned" {
				fail(w, 404, "not banned")
				return
			}
			reason := "protected_ip"
			if e.Error() == "invalid duration" {
				reason = "invalid_duration"
				if preset != "" {
					reason = "invalid_preset"
				} else if n > 31536000 {
					reason = "duration_too_long"
				} else if data.Seconds == nil {
					reason = "missing_duration"
				}
			} else if e.Error() != "protected ip" && e.Error() != "local ip" {
				fail(w, 503, "ban unavailable")
				return
			}
			w.Header().Set("X-Ban-Error", reason)
			fail(w, 400, reason)
			return
		}
		u.action = "ip_unban"
		if !revoke {
			u.action = "ip_ban"
			out["closed_connections"] = s.live.revokeIP(target)
			out["self_ban"] = self
		}
		out["ok"] = true
	}
	if target != "" {
		limit, offset = 1, 0
	}
	rows, e := storage.Rows(s.db, `SELECT *,revoked_ts IS NULL AND (permanent OR expires_ts>unixepoch()) active,
 CASE WHEN NOT permanent THEN max(0,expires_ts-unixepoch()) END remaining_seconds FROM ip_bans
 WHERE (?='' OR ip=?) AND (? OR (revoked_ts IS NULL AND (permanent OR expires_ts>unixepoch()))) ORDER BY updated_ts DESC,ip LIMIT ? OFFSET ?`, target, target, target != "" || q.Get("include_inactive") == "1", limit+1, offset)
	if e != nil {
		fail(w, 503, "bans unavailable")
		return
	}
	for _, row := range rows {
		row["active"] = row["active"] == int64(1)
		row["permanent"] = row["permanent"] == int64(1)
	}
	counts, e := storage.Rows(s.db, `SELECT count(*) total,count(*) FILTER(WHERE revoked_ts IS NULL AND (permanent OR expires_ts>unixepoch())) active,
 count(*) FILTER(WHERE revoked_ts IS NULL AND permanent) permanent,count(*) FILTER(WHERE created_ts>=unixepoch()-unixepoch()%86400) created_today,
 (SELECT count(*) FROM ip_ban_events) events,unixepoch() now FROM ip_bans`)
	if e != nil {
		fail(w, 503, "counters unavailable")
		return
	}
	out["counters"] = counts[0]
	if r.Method == "GET" {
		out["page"] = M{"offset": offset, "limit": limit, "has_more": len(rows) > limit}
		out["items"] = rows[:min(limit, len(rows))]
		out["presets"] = []M{{"id": "15m", "seconds": 900}, {"id": "1h", "seconds": 3600}, {"id": "24h", "seconds": 86400}, {"id": "7d", "seconds": 604800}, {"id": "permanent", "seconds": nil}}
		out["max_seconds"], out["snapshot_ttl_seconds"] = 31536000, 0
	} else if len(rows) > 0 {
		out["ban"] = rows[0]
	}
	reply(w, 200, out)
}

// accessKind matches the browser's distinction between polling and explicit visits.
func accessKind(path string, r *http.Request) string {
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return "websocket"
	}
	for _, prefix := range []string{"/api/admin/logs", "/api/admin/runtime-logs", "/api/admin/access", "/api/admin/dashboard", "/api/admin/overview", "/api/admin/alerts", "/api/notifications"} {
		if strings.HasPrefix(path, prefix) {
			return "admin_poll"
		}
	}
	if strings.HasPrefix(path, "/api/") {
		return "api"
	}
	return "page"
}

// deniedAccess retains the enforcement decision, without a URL query, payload or login credential.
func (s *Server) deniedAccess(r *http.Request, ip string, status int, decision string) {
	if s.events != nil {
		s.events.Write(audit.Event{IP: ip, Method: r.Method, Status: status, Decision: decision, Kind: accessKind(r.URL.Path, r), Agent: clip(r.UserAgent(), 256)})
	}
}

// accessWhere accepts only known query fields and bounds all detail and export windows.
func accessWhere(q url.Values, start, end int64) (string, []any) {
	where := " WHERE ts BETWEEN ? AND ?"
	args := []any{start, end}
	for _, key := range strings.Fields("source_ip country identity status decision kind account request_id") {
		if v := q.Get(key); v != "" {
			where += " AND " + key + "=?"
			args = append(args, v)
		}
	}
	if q.Get("include_admin_poll") != "1" && q.Get("include_admin_poll") != "true" {
		where += " AND kind!='admin_poll'"
	}
	if q.Get("kind") == "" {
		where += " AND kind!='websocket_end'"
	}
	switch q.Get("status_class") {
	case "4xx":
		where += " AND status BETWEEN 400 AND 499"
	case "5xx":
		where += " AND status>=500"
	}
	if v := q.Get("q"); v != "" {
		where += " AND (instr(path_sample,?)>0 OR instr(route_template,?)>0)"
		args = append(args, clip(v, 128), clip(v, 128))
	}
	if v := q.Get("ban_state"); v == "active" || v == "clear" {
		where += " AND EXISTS(SELECT 1 FROM ip_bans b WHERE b.ip=access_records.source_ip AND b.revoked_ts IS NULL AND (b.permanent OR b.expires_ts>unixepoch()))=?"
		args = append(args, v == "active")
	}
	return where, args
}

const accessTotals = `count(*) requests,coalesce(sum(status BETWEEN 400 AND 499),0) errors_4xx,coalesce(sum(status>=500),0) errors_5xx,
 coalesce(sum(decision='deny_ban'),0) denied_ban,coalesce(sum(decision='deny_geo'),0) denied_geo,coalesce(sum(decision='observe_geo'),0) observe_geo`

// accessHints reports the same bounded observation thresholds without changing the ban list.
func (s *Server) accessHints(end int64, window int, poll bool) (M, error) {
	rows, e := storage.Rows(s.db, `SELECT source_ip,count(*) total,sum(status=404) not_found,sum(status IN (401,403)) auth_failures,sum(status=429) rate_limited,
 count(DISTINCT CASE WHEN route_template='' THEN path_sample END) unknown_paths,
 count(DISTINCT CASE WHEN route_template LIKE '/admin%' OR route_template LIKE '/api/admin%' THEN route_template END) sensitive_paths
 FROM (SELECT source_ip,status,path_sample,route_template FROM access_records WHERE ts BETWEEN ? AND ? AND (? OR kind!='admin_poll') ORDER BY id DESC LIMIT 20000)
 GROUP BY source_ip HAVING not_found>=20 OR auth_failures>=10 OR rate_limited>=5 OR unknown_paths>=30 OR sensitive_paths>=8 ORDER BY total DESC LIMIT 50`, end-int64(window), end, poll)
	if e != nil {
		return nil, e
	}
	thresholds := map[string]int64{"many_404": 20, "auth_failures": 10, "rate_limited": 5, "many_unknown_paths": 30, "sensitive_entrypoints": 8}
	hints := []M{}
	for _, row := range rows {
		reasons := []M{}
		for _, pair := range [][2]string{{"not_found", "many_404"}, {"auth_failures", "auth_failures"}, {"rate_limited", "rate_limited"}, {"unknown_paths", "many_unknown_paths"}, {"sensitive_paths", "sensitive_entrypoints"}} {
			if n := row[pair[0]].(int64); n >= thresholds[pair[1]] {
				reasons = append(reasons, M{"kind": pair[1], "count": n, "threshold": thresholds[pair[1]]})
			}
		}
		hints = append(hints, M{"source_ip": row["source_ip"], "window_seconds": window, "total_requests": row["total"], "basis": row, "reasons": reasons})
	}
	return M{"hints": hints, "thresholds": thresholds, "window": M{"from_ts": end - int64(window), "to_ts": end, "seconds": window}, "scanned_rows_limit": 20000, "note": "线索只描述统计特征，不能据此判断是否发生入侵。"}, nil
}

// access returns bounded per-IP summaries, paginated request rows or an administrator export.
func (s *Server) access(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	op := strings.TrimPrefix(r.URL.Path, "/api/admin/access/")
	if op == "export" {
		var data M
		if !body(w, r, &data) {
			return
		}
		q = url.Values{}
		for k, v := range data {
			if v != nil {
				q.Set(k, fmt.Sprint(v))
			}
		}
		current(r).action = "access_export"
	}
	limit, offset, ok := pageBounds(q)
	if !ok {
		fail(w, 422, "invalid page")
		return
	}
	s.events.Barrier(r.Context())
	end, _ := strconv.ParseInt(q.Get("to_ts"), 10, 64)
	if end <= 0 {
		end = time.Now().Unix()
	}
	start, _ := strconv.ParseInt(q.Get("from_ts"), 10, 64)
	if start > end {
		start, end = end, start
	}
	start = max(0, start, end-31*86400)
	window := M{"from_ts": start, "to_ts": end}
	enabled := s.db.Setting("access_log_enabled", "true") != "false"
	retention, _ := strconv.Atoi(s.db.Setting("access_retention_days", "7"))
	where, args := accessWhere(q, start, end)
	if op == "records" || op == "export" {
		if op == "export" {
			limit = 10000
		} else if v := q.Get("before_id"); v != "" {
			n, e := strconv.ParseInt(v, 10, 64)
			if e != nil || n < 0 {
				fail(w, 422, "invalid cursor")
				return
			}
			where += " AND id<?"
			args = append(args, n)
		}
		rows, e := storage.Rows(s.db, "SELECT * FROM access_records"+where+" ORDER BY id DESC LIMIT ?", append(args, limit+1)...)
		if e != nil {
			fail(w, 503, "access unavailable")
			return
		}
		var next any
		more := len(rows) > limit
		if more {
			rows = rows[:limit]
			next = rows[limit-1]["id"]
		}
		if op == "records" {
			reply(w, 200, M{"items": rows, "page": M{"has_more": more, "next_before_id": next}, "window": window})
			return
		}
		format := q.Get("format")
		if format == "" {
			format = "csv"
		}
		if format != "csv" && format != "json" {
			fail(w, 400, "invalid format")
			return
		}
		w.Header().Set("Content-Disposition", `attachment; filename="scrcpygate-access.`+format+`"`)
		slices.Reverse(rows)
		if format == "json" {
			reply(w, 200, M{"records": rows, "exported_count": len(rows), "truncated": more})
		} else {
			writeCSV(w, strings.Fields("ts source_ip ip_version country identity account method kind route_template path_sample status duration_ms decision request_id user_agent"), rows)
		}
		return
	}
	var dropped, last, overlapping int64
	if s.db.QueryRow("SELECT coalesce(sum(dropped),0),coalesce(max(last_seen_ts),0),coalesce(sum(dropped) FILTER(WHERE bucket_ts BETWEEN ? AND ?),0) FROM access_ip_summary WHERE dropped>0", start-start%3600, end).Scan(&dropped, &last, &overlapping) != nil {
		fail(w, 503, "access unavailable")
		return
	}
	observation := M{"enabled": enabled, "retention_days": retention, "row_cap": 200000, "sampled": dropped > 0, "dropped_total": dropped, "last_drop_ts": last}
	if op == "status" {
		health := s.events.Health()
		observation["writer"] = health
		observation["degraded"] = dropped > 0 || health["ok"] != true
		observation["dropped"] = M{"sampled": dropped > 0, "dropped_total": dropped, "last_drop_ts": last}
		w.Header().Set("X-Access-Observation", map[bool]string{true: "degraded", false: "ok"}[observation["degraded"] == true])
		reply(w, 200, observation)
		return
	}
	seconds := 600
	if v := q.Get("window_seconds"); v != "" {
		seconds, _ = strconv.Atoi(v)
		if seconds < 60 || seconds > 86400 {
			fail(w, 422, "invalid window")
			return
		}
	}
	hints, e := s.accessHints(end, seconds, q.Get("include_admin_poll") == "1")
	if e != nil {
		fail(w, 503, "hints unavailable")
		return
	}
	if op == "hints" {
		reply(w, 200, hints)
		return
	}
	stats, e := storage.Rows(s.db, "SELECT "+accessTotals+",count(DISTINCT source_ip) distinct_ips FROM access_records"+where, args...)
	if e != nil {
		fail(w, 503, "statistics unavailable")
		return
	}
	rows, e := storage.Rows(s.db, `SELECT a.*,b.expires_ts ban_expires_ts,b.ip IS NOT NULL ban_active,coalesce(b.permanent,0) ban_permanent FROM (
 SELECT source_ip,max(country) country,min(ts) first_seen_ts,max(ts) last_seen_ts,0 dropped,`+accessTotals+` FROM access_records`+where+` AND source_ip!=''
 GROUP BY source_ip ORDER BY max(ts) DESC,source_ip LIMIT ? OFFSET ?) a LEFT JOIN ip_bans b ON b.ip=a.source_ip AND b.revoked_ts IS NULL AND (b.permanent OR b.expires_ts>unixepoch()) ORDER BY a.last_seen_ts DESC,a.source_ip`, append(args, limit+1, offset)...)
	if e != nil {
		fail(w, 503, "summary unavailable")
		return
	}
	geo, meta := s.openGeo()
	if geo != nil {
		defer geo.Close()
	}
	for _, row := range rows[:min(len(rows), limit)] {
		addr, _ := netip.ParseAddr(row["source_ip"].(string))
		kind, country, status := geoLookup(geo, addr)
		if kind != "public" {
			status = kind
		}
		row["current_country"], row["geo_lookup_status"], row["geo_db_epoch"] = country, status, meta["epoch"]
		row["ban_active"] = row["ban_active"] == int64(1)
		row["ban_permanent"] = row["ban_permanent"] == int64(1)
	}
	stats[0]["window"] = window
	// Drops are counted by hour for all IPs, so a filtered request count cannot be inferred.
	stats[0]["dropped"], stats[0]["sampled"] = nil, overlapping > 0
	if overlapping == 0 {
		stats[0]["dropped"] = 0
	}
	stats[0]["dropped_in_overlapping_hours"], stats[0]["drop_count_scope"] = overlapping, "overlapping_hours"
	reply(w, 200, M{"items": rows[:min(len(rows), limit)], "page": M{"has_more": len(rows) > limit, "limit": limit, "offset": offset}, "window": window, "stats": stats[0], "hints": hints, "observation": observation, "settings": M{"accessLogEnabled": enabled, "accessRetentionDays": retention}})
}
