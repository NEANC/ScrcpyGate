package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const logBase = "webscrcpy.log"

type logFiles struct {
	mu, exporting sync.Mutex
	server        *Server
}
type logPart struct {
	path, id string
	number   int
	info     os.FileInfo
}

var logNames = regexp.MustCompile(`^webscrcpy\.log(?:\.([0-9]+))?$`)
var logSensitive = regexp.MustCompile(`(?i)(?:https?://|wss?://|[\w.-]+[?]|authorization|bearer |basic |cookie|passw|secret|token|csrf|api[_-]?key|session[_-]?id|private[_-]?key|(?:\d+\.){3}\d+:|\[[0-9a-f:]+\]:|(?:endpoint|address|serial|device_id|pwd|sid)["']?\s*[:=]).*`)
var logLevels = []string{"debug", "info", "warning", "error", "critical"}

// checkedLog never opens a symlink and verifies the file identity again after opening it.
func checkedLog(path string, flag int) (*os.File, logPart, error) {
	st, e := os.Lstat(path)
	if e != nil && (!os.IsNotExist(e) || flag&os.O_CREATE == 0) {
		return nil, logPart{}, e
	}
	if st != nil && !st.Mode().IsRegular() {
		return nil, logPart{}, os.ErrPermission
	}
	if st == nil {
		flag |= os.O_EXCL
	}
	f, e := os.OpenFile(path, flag, 0600)
	if e != nil {
		return nil, logPart{}, e
	}
	opened, e := f.Stat()
	if e != nil || !opened.Mode().IsRegular() || st != nil && !os.SameFile(st, opened) {
		f.Close()
		return nil, logPart{}, os.ErrPermission
	}
	id, e := logIdentity(f)
	if e != nil {
		f.Close()
		return nil, logPart{}, e
	}
	return f, logPart{path: path, id: id, info: opened}, nil
}

// RuntimeHandler records just the event message and level, never arbitrary nested attributes.
func (s *Server) RuntimeHandler() slog.Handler { return &s.logs }

// Enabled follows live configuration changes without reopening a persistent handle.
func (l *logFiles) Enabled(_ context.Context, level slog.Level) bool {
	c := l.server.cfg
	var threshold slog.Level
	_ = threshold.UnmarshalText([]byte(strings.ReplaceAll(strings.ToUpper(c.String("LOG_LEVEL", "INFO")), "WARNING", "WARN")))
	return c.Bool("LOG_FILE_ENABLED", true) && level >= threshold
}

// WithAttrs discards untrusted context fields before serialization.
func (l *logFiles) WithAttrs([]slog.Attr) slog.Handler { return l }

// WithGroup never admits nested attributes into the file.
func (l *logFiles) WithGroup(string) slog.Handler { return l }

// Handle serializes append and rotation with the file snapshot operations.
func (l *logFiles) Handle(_ context.Context, r slog.Record) error {
	level := strings.ToLower(r.Level.String())
	if level == "warn" {
		level = "warning"
	}
	msg := logSensitive.ReplaceAllString(clip(r.Message, 4096), "[redacted]")
	raw, e := json.Marshal(M{"timestamp": r.Time.UTC(), "severity": level, "message": msg, "logger": "scrcpygate"})
	if e != nil {
		return e
	}
	raw = append(raw, '\n')
	l.mu.Lock()
	defer l.mu.Unlock()
	path := filepath.Join(l.server.db.Dir, logBase)
	f, p, e := checkedLog(path, os.O_APPEND|os.O_WRONLY|os.O_CREATE)
	if e != nil {
		return e
	}
	c := l.server.cfg
	if p.info.Size()+int64(len(raw)) > int64(min(1<<30, max(256<<10, c.Int("LOG_MAX_BYTES", 5<<20)))) {
		f.Close()
		count := min(50, max(1, c.Int("LOG_BACKUP_COUNT", 5)))
		for n := count; n > 0; n-- {
			src, dst := logPath(l.server.db.Dir, n-1), logPath(l.server.db.Dir, n)
			if _, e = os.Lstat(src); os.IsNotExist(e) {
				continue
			}
			for _, candidate := range []string{src, dst} {
				check, _, err := checkedLog(candidate, os.O_RDONLY)
				if os.IsNotExist(err) && candidate == dst {
					continue
				}
				if err != nil {
					return err
				}
				check.Close()
			}
			if e = os.Rename(src, dst); e != nil {
				return e
			}
		}
		f, _, e = checkedLog(path, os.O_APPEND|os.O_WRONLY|os.O_CREATE)
		if e != nil {
			return e
		}
	}
	_, e = f.Write(raw)
	closeErr := f.Close()
	return errors.Join(e, closeErr)
}

// logPath accepts only the active file or an integer rotation.
func logPath(dir string, n int) string {
	path := filepath.Join(dir, logBase)
	if n != 0 {
		path += "." + strconv.Itoa(n)
	}
	return path
}

// inventory hashes only retired files so ordinary appends leave an outstanding confirmation valid.
func (l *logFiles) inventory(strict bool) (M, []logPart, error) {
	items, e := os.ReadDir(l.server.db.Dir)
	if e != nil {
		return nil, nil, e
	}
	var active, rotated int64
	var text strings.Builder
	var files []logPart
	segments := []int{}
	for _, item := range items {
		m := logNames.FindStringSubmatch(item.Name())
		if m == nil {
			continue
		}
		f, p, e := checkedLog(filepath.Join(l.server.db.Dir, item.Name()), os.O_RDONLY)
		if e != nil {
			if strict {
				return nil, nil, e
			}
			continue
		}
		f.Close()
		if m[1] == "" {
			active = p.info.Size()
		} else {
			n, e := strconv.Atoi(m[1])
			if e != nil || n < 1 {
				continue
			}
			p.number = n
			if n <= 999999 {
				segments = append(segments, n)
			}
			rotated += p.info.Size()
			fmt.Fprintln(&text, item.Name(), p.id, p.info.Size(), p.info.ModTime().UnixNano())
		}
		files = append(files, p)
	}
	slices.Sort(segments)
	return M{"active_bytes": active, "rotated_bytes": rotated, "rotated_count": len(segments), "segments": segments, "snapshot": storage.Digest(text.String())}, files, nil
}

// cleanup rechecks identity and metadata immediately before removing each retired regular file.
func (l *logFiles) cleanup(snapshot string, cutoff time.Time) (M, int) {
	if !l.exporting.TryLock() {
		return nil, 409
	}
	defer l.exporting.Unlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	info, files, e := l.inventory(false)
	if e != nil {
		return nil, 503
	}
	if cutoff.IsZero() && snapshot != info["snapshot"] {
		return nil, 409
	}
	var removed, failed int
	var size int64
	for _, p := range files {
		if p.number == 0 || !cutoff.IsZero() && !p.info.ModTime().Before(cutoff) {
			continue
		}
		st, e := os.Lstat(p.path)
		if e != nil || !os.SameFile(st, p.info) || !st.ModTime().Equal(p.info.ModTime()) || st.Size() != p.info.Size() || os.Remove(p.path) != nil {
			failed++
			continue
		}
		removed++
		size += st.Size()
	}
	return M{"removed": removed, "failed": failed, "removed_bytes": size}, 200
}

// PruneLogs respects zero-day unlimited retention and never touches the active log.
func (s *Server) PruneLogs(now time.Time) {
	days, _ := strconv.Atoi(s.db.Setting("runtime_retention_days", "30"))
	if days > 0 && days <= 30 {
		s.logs.cleanup("", now.AddDate(0, 0, -days))
	}
}

// runtimeLogs reads one bounded, cursor-checked page and preserves its original line separators.
func (s *Server) runtimeLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	level := strings.ToLower(q.Get("min_severity"))
	rank := slices.Index(logLevels, level)
	if rank < 0 && level != "" {
		fail(w, 422, "invalid severity")
		return
	}
	numbers := map[string]int{"segment": 0, "lines": 300}
	for k := range numbers {
		if q.Has(k) {
			v, e := strconv.Atoi(q.Get(k))
			if e != nil {
				fail(w, 422, "invalid number")
				return
			}
			numbers[k] = v
		}
	}
	n := numbers["segment"]
	if n < 0 || n > 999999 {
		fail(w, 422, "invalid segment")
		return
	}
	limit := max(20, min(2000, numbers["lines"]))
	id := q.Get("identity")
	f, p, e := checkedLog(logPath(s.db.Dir, n), os.O_RDONLY)
	var end, size int64
	var block []byte
	var start int64
	if e != nil {
		if !os.IsNotExist(e) || n != 0 || id != "" || q.Has("end") {
			fail(w, 422, "log changed")
			return
		}
	} else {
		defer f.Close()
		size = p.info.Size()
		end = size
		if q.Has("end") {
			end, e = strconv.ParseInt(q.Get("end"), 10, 64)
			if id == "" || e != nil || end <= 0 || end > size {
				fail(w, 422, "invalid log cursor")
				return
			}
		}
		if id != "" && id != p.id {
			fail(w, 422, "log changed")
			return
		}
		maxBytes := min(16<<20, max(64<<10, s.cfg.Int("LOG_TAIL_MAX_BYTES", 2<<20)))
		start = max(0, end-int64(maxBytes)-1)
		block = make([]byte, end-start)
		if _, e = f.ReadAt(block, start); e != nil {
			fail(w, 422, "log changed")
			return
		}
	}
	scanned := len(block)
	if start > 0 {
		idx := bytes.IndexByte(block, '\n')
		if idx < 0 || idx == len(block)-1 {
			fail(w, 422, "oversized record")
			return
		}
		block = block[idx+1:]
	}
	count := 0
	for i := len(block) - 2; i >= 0; i-- {
		if block[i] == '\n' {
			count++
			if count == limit {
				block = block[i+1:]
				break
			}
		}
	}
	next := end - int64(len(block))
	logs := []string{}
	entries := []M{}
	for line := range strings.Lines(string(block)) {
		raw := strings.TrimRight(line, "\r\n")
		entry := M{}
		if json.Unmarshal([]byte(raw), &entry) != nil || entry == nil {
			severity := "unknown"
			for _, v := range logLevels {
				if strings.Contains(raw, strings.ToUpper(v)) {
					severity = v
					break
				}
			}
			entry = M{"severity": severity, "message": raw}
		}
		entry["raw"] = raw
		logs = append(logs, raw)
		sev := strings.ToLower(fmt.Sprint(entry["severity"]))
		if slices.Index(logLevels, sev) >= rank {
			entries = append(entries, entry)
		}
	}
	meta := M{"file_id": p.id, "next_end": next, "file_size_bytes": size, "returned_entries": len(entries), "matching_entries": len(entries), "min_severity": level, "truncated": next > 0, "byte_limit_hit": start > 0, "line_limit_hit": count == limit, "tail_bytes_read": scanned, "queue_flush_completed": true, "audit_queue": s.events.Health(), "file_enabled": s.cfg.Bool("LOG_FILE_ENABLED", true)}
	reply(w, 200, M{"entries": entries, "logs": logs, "raw_text": string(block), "meta": meta})
}

// logStorage separates on-demand disk usage from snapshot-confirmed cleanup.
func (s *Server) logStorage(w http.ResponseWriter, r *http.Request) {
	if r.Method == "POST" {
		var input struct {
			Scope    string `json:"scope"`
			Snapshot string `json:"snapshot"`
		}
		if !body(w, r, &input) {
			return
		}
		if input.Scope != "rotated" || input.Snapshot == "" {
			fail(w, 400, "missing confirmation")
			return
		}
		report, status := s.logs.cleanup(input.Snapshot, time.Time{})
		if status != 200 {
			fail(w, status, "log snapshot unavailable")
			return
		}
		current(r).action = "runtime_log_cleanup"
		reply(w, 200, report)
		return
	}
	s.logs.mu.Lock()
	report, _, e := s.logs.inventory(false)
	s.logs.mu.Unlock()
	if e != nil {
		fail(w, 503, "log storage unavailable")
		return
	}
	var audit, access any
	_ = s.db.QueryRow(`SELECT sum(CASE WHEN s.tbl_name NOT LIKE 'access_%' THEN d.pgsize ELSE 0 END),sum(CASE WHEN s.tbl_name LIKE 'access_%' THEN d.pgsize ELSE 0 END)
    FROM sqlite_master s JOIN dbstat d ON d.name=s.name WHERE s.tbl_name IN ('audit_log','audit_alerts','audit_integrity_state','access_records','access_ip_summary')`).Scan(&audit, &access)
	report["audit_bytes"], report["access_bytes"], report["video_bytes"], report["alas_bytes"] = audit, access, s.mirrors.CacheBytes(), 0
	reply(w, 200, report)
}
