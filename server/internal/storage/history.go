package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"time"
)

type History struct{ *sql.DB }
type Seat struct {
	ID, Device, Owner, Seat, Username string
	Started, Expires, Stopped         float64
}
type Sample struct {
	Seq   int64  `json:"seq"`
	T     int64  `json:"t"`
	Kind  string `json:"kind"`
	Level any    `json:"level"`
	Data  any    `json:"data"`
}

const retention = 7 * 86400

var ErrCheckpoint = errors.New("record_invalid_payload")
var sampleID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
var sampleTag = regexp.MustCompile(`^[a-zA-Z0-9_+ /·-]{1,64}$`)

// OpenHistory preserves the independent Python diagnostics database and its cascading deletes.
func OpenHistory(dir string) (*History, error) {
	db, e := openSQLite(dir, "mirror-history.sqlite3")
	if e != nil {
		return nil, e
	}
	_, e = db.Exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS deleted(sid TEXT PRIMARY KEY, until REAL);
 CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, device TEXT, owner TEXT, started REAL, expires REAL, stopped REAL, size INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS seats(sid TEXT REFERENCES sessions ON DELETE CASCADE, seat TEXT, username TEXT, ip TEXT, joined REAL, updated REAL, status TEXT, PRIMARY KEY(sid,seat));
 CREATE TABLE IF NOT EXISTS events(sid TEXT, seat TEXT, stream TEXT, seq INTEGER, stamp INTEGER, kind TEXT, level TEXT, data TEXT,
 PRIMARY KEY(sid,seat,stream,seq), FOREIGN KEY(sid,seat) REFERENCES seats ON DELETE CASCADE);`)
	if e != nil {
		db.Close()
		return nil, e
	}
	return &History{db}, nil
}

// Rows returns explicitly selected columns with their SQL aliases for API projections.
func Rows(db interface {
	Query(string, ...any) (*sql.Rows, error)
}, query string, args ...any) ([]map[string]any, error) {
	rows, e := db.Query(query, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	cols, e := rows.Columns()
	if e != nil {
		return nil, e
	}
	values := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range cols {
		ptrs[i] = &values[i]
	}
	out := []map[string]any{}
	for rows.Next() {
		if e := rows.Scan(ptrs...); e != nil {
			return nil, e
		}
		row := make(map[string]any, len(cols))
		for i, key := range cols {
			row[key] = values[i]
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// project keeps only numeric diagnostics and short categorical labels. Never store raw timelines.
func (s Sample) project() (string, string, error) {
	if s.Seq <= 0 || s.Seq >= 1<<53 || s.T <= 0 || s.T >= 1e14 || !sampleID.MatchString(s.Kind) {
		return "", "", ErrCheckpoint
	}
	data, _ := s.Data.(map[string]any)
	fields := map[string]any{}
	for k, v := range data {
		switch k {
		case "seconds", "receivedMbps", "receivedFps", "decodedFps", "presentedFps", "browserDropped", "rtcDropped", "rttMs",
			"lossPercent", "rtpPacketsLost", "jitterMs", "bufferMs", "freezes", "freezeMs", "decodeMs", "pli", "nack", "targetMs",
			"elapsed_ms", "fps", "mbps", "sequence", "last_fed", "retry", "bytes", "width", "height", "waited_ms", "count",
			"displayGapMs", "nominalMs", "receiveGapMs", "publishGapMs", "processMs", "mseAheadMs", "callbackLagMs",
			"gatewayFrames", "gatewayAgeMs", "gatewayGapMs", "gatewayGapAgeMs", "gatewayWorkMs", "gatewaySeq", "sourcePtsGapMs",
			"probeRttMs", "windowMs", "ageMs", "statsAgeMs", "openGapMs":
			if n, ok := v.(float64); ok && n > -1e15 && n < 1e15 {
				fields[k] = n
			}
		case "stage", "route", "reason", "media", "rtc_route", "rtc_fallback_reason", "issue", "event", "phase", "device_to_gateway_video", "transport", "ice_path":
			if tag, ok := v.(string); ok && sampleTag.MatchString(tag) {
				fields[k] = tag
			}
		}
	}
	level, _ := s.Level.(string)
	if level != "warn" && level != "error" {
		level = "info"
	}
	b, e := json.Marshal(fields)
	return level, string(b), e
}

// Purge expires old sessions and the short-lived tombstones for in-flight requests.
func (h *History) Purge() error {
	_, e := h.Exec(`DELETE FROM deleted WHERE until<=unixepoch(); DELETE FROM sessions WHERE started<unixepoch()-604800`)
	return e
}

// Append serializes quota checks, idempotent event inserts and retention in one write transaction.
func (h *History) Append(m Seat, ip, stream, status string, samples []Sample) error {
	if samples == nil || len(samples) > 64 || !sampleID.MatchString(stream) || (status != "recording" && status != "paused" && status != "finished") {
		return ErrCheckpoint
	}
	tx, e := h.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	now := float64(time.Now().UnixMilli()) / 1000
	if _, e = tx.Exec(`INSERT OR IGNORE INTO sessions(id,device,owner,started,expires) SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM deleted WHERE sid=?)`, m.ID, m.Device, m.Owner, m.Started, m.Expires, m.ID); e != nil {
		return e
	}
	var size int64
	if e = tx.QueryRow("SELECT size FROM sessions WHERE id=? AND device=? AND owner=?", m.ID, m.Device, m.Owner).Scan(&size); e == sql.ErrNoRows {
		return ErrCheckpoint
	} else if e != nil {
		return e
	}
	if m.Stopped != 0 {
		if _, e = tx.Exec("UPDATE sessions SET stopped=? WHERE id=?", m.Stopped, m.ID); e != nil {
			return e
		}
	}
	if _, e = tx.Exec(`INSERT INTO seats VALUES(?,?,?,?,?,?,?) ON CONFLICT(sid,seat) DO UPDATE SET
 updated=excluded.updated,ip=excluded.ip,status=excluded.status WHERE seats.status!='left'`, m.ID, m.Seat, m.Username, ip, now, now, status); e != nil {
		return e
	}
	for _, sample := range samples {
		level, data, e := sample.project()
		if e != nil {
			return e
		}
		result, e := tx.Exec("INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?,?)", m.ID, m.Seat, stream, sample.Seq, sample.T, sample.Kind, level, data)
		if e != nil {
			return e
		}
		n, e := result.RowsAffected()
		if e != nil {
			return e
		}
		size += n * int64(len(data)+256)
		if size > 8<<20 {
			return ErrCheckpoint
		}
	}
	if _, e = tx.Exec("UPDATE sessions SET size=? WHERE id=?", size, m.ID); e != nil {
		return e
	}
	if _, e = tx.Exec(`DELETE FROM sessions WHERE started<? OR id IN (
 SELECT id FROM (SELECT id, row_number() OVER w AS n, sum(size) OVER w AS used FROM sessions WINDOW w AS (ORDER BY started DESC,rowid DESC))
 WHERE n>100 OR used>67108864)`, now-retention); e != nil {
		return e
	}
	var exists bool
	if e = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?)", m.ID).Scan(&exists); e != nil {
		return e
	}
	if !exists {
		return ErrCheckpoint
	}
	return tx.Commit()
}

// Finish records either a single departure or the end of a recording.
func (h *History) Finish(id, seat string) error {
	if seat == "" {
		_, e := h.Exec("UPDATE sessions SET stopped=unixepoch('subsec') WHERE id=? AND stopped IS NULL", id)
		return e
	}
	_, e := h.Exec("UPDATE seats SET status='left',updated=unixepoch('subsec') WHERE sid=? AND seat=?", id, seat)
	return e
}

// History pins counts and the sorted event stream to one revision before handing off JSON encoding.
func (h *History) History(device, id string, offset int, export bool) (map[string]any, error) {
	if export && id == "" {
		return nil, nil
	}
	tx, e := h.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback()
	sessions, e := Rows(tx, `SELECT id,owner,started,expires,stopped FROM sessions WHERE device=? AND started>=? AND (?='' OR id=?) ORDER BY started DESC LIMIT 100`, device, time.Now().Unix()-retention, id, id)
	if e != nil {
		return nil, e
	}
	for _, item := range sessions {
		seats, e := Rows(tx, `SELECT s.seat,s.username,s.ip,s.joined,s.updated,s.status,count(e.seq) AS entries,
  count(CASE WHEN e.level IN ('warn','error') THEN 1 END) AS issues FROM seats s LEFT JOIN events e ON s.sid=e.sid AND s.seat=e.seat
  WHERE s.sid=? GROUP BY s.seat ORDER BY s.joined`, item["id"])
		if e != nil {
			return nil, e
		}
		started := item["started"].(float64)
		last := started
		for _, seat := range seats {
			last = max(last, seat["updated"].(float64))
		}
		end, ok := item["stopped"].(float64)
		if !ok {
			end = last
		}
		item["seats"], item["last"], item["duration"] = seats, last, max(0, int(end-started))
	}
	result := map[string]any{"sessions": sessions}
	if id == "" || len(sessions) == 0 {
		if export {
			return nil, nil
		}
		return result, tx.Commit()
	}
	limit := 301
	if export {
		limit, offset = -1, 0
	}
	events, e := Rows(tx, `SELECT seat,stamp AS t,kind,level,data FROM events WHERE sid=? ORDER BY stamp,rowid LIMIT ? OFFSET ?`, id, limit, max(0, offset))
	if e != nil {
		return nil, e
	}
	if e = tx.Commit(); e != nil {
		return nil, e
	}
	if export {
		result = map[string]any{"session": sessions[0]}
	} else {
		result["more"] = len(events) > 300
		events = events[:min(len(events), 300)]
	}
	for _, row := range events {
		row["data"] = json.RawMessage(row["data"].(string))
	}
	result["events"] = events
	return result, nil
}

// Delete prevents late checkpoint retries from recreating the deleted session.
func (h *History) Delete(device, id string) error {
	tx, e := h.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	var removed string
	if e = tx.QueryRow("DELETE FROM sessions WHERE device=? AND id=? AND (stopped IS NOT NULL OR expires<=unixepoch('subsec')) RETURNING id", device, id).Scan(&removed); e != nil {
		return e
	}
	if _, e = tx.Exec("INSERT INTO deleted VALUES(?,unixepoch()+3600)", id); e != nil {
		return e
	}
	return tx.Commit()
}
