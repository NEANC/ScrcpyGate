package api

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"time"
)

var errLogLimit = errors.New("export_too_large")
var errLogChanged = errors.New("export_logs_changed")

type exportBudget struct {
	ctx    context.Context
	left   int64
	target io.Writer
}

// Write checks the uncompressed size and deadline before each member write.
func (b *exportBudget) Write(p []byte) (int, error) {
	if e := b.ctx.Err(); e != nil {
		return 0, e
	}
	b.left -= int64(len(p))
	if b.left < 0 {
		return 0, errLogLimit
	}
	return b.target.Write(p)
}

// logArchive writes a single read snapshot plus only the approved runtime files.
func (s *Server) logArchive(ctx context.Context, dest io.Writer, runtimeOnly bool) error {
	z := zip.NewWriter(dest)
	budget := exportBudget{ctx: ctx, left: int64(min(2<<30, max(1<<20, s.cfg.Int("LOG_EXPORT_MAX_BYTES", 512<<20))))}
	files := []M{}
	counts := M{}
	manifest := M{"schema_version": 1, "scope": "runtime", "started_at": time.Now().Unix(), "counts": counts, "truncated": false}
	member := func(name string, write func(io.Writer) error) error {
		w, e := z.Create(name)
		if e != nil {
			return e
		}
		hash := sha256.New()
		budget.target = io.MultiWriter(w, hash)
		before := budget.left
		if e = write(&budget); e != nil {
			return e
		}
		files = append(files, M{"name": name, "bytes": before - budget.left, "sha256": fmt.Sprintf("%x", hash.Sum(nil))})
		return nil
	}
	if !runtimeOnly {
		manifest["scope"], manifest["audit_consistent"] = "all_retained_logs", true
		tx, e := s.db.BeginTx(ctx, nil)
		if e != nil {
			return e
		}
		defer tx.Rollback()
		for _, table := range []struct{ name, file, key string }{{"audit_log", "audit", "id"}, {"audit_alerts", "alerts", "event_id"}, {"audit_integrity_state", "integrity", "singleton"}} {
			count := 0
			e = member(table.file+".jsonl", func(w io.Writer) error {
				rows, e := tx.QueryContext(ctx, "SELECT * FROM "+table.name+" ORDER BY "+table.key)
				if e != nil {
					return e
				}
				defer rows.Close()
				cols, e := rows.Columns()
				if e != nil {
					return e
				}
				values, ptrs := make([]any, len(cols)), make([]any, len(cols))
				for i := range cols {
					ptrs[i] = &values[i]
				}
				record := M{}
				enc := json.NewEncoder(w)
				enc.SetEscapeHTML(false)
				for rows.Next() {
					if e = rows.Scan(ptrs...); e != nil {
						return e
					}
					for i, k := range cols {
						record[k] = values[i]
					}
					if e = enc.Encode(record); e != nil {
						return e
					}
					count++
				}
				return rows.Err()
			})
			if e != nil {
				return e
			}
			counts[table.name], files[len(files)-1]["rows"] = count, count
		}
		if e = tx.Commit(); e != nil {
			return e
		}
	}
	s.logs.mu.Lock()
	_, parts, e := s.logs.inventory(true)
	s.logs.mu.Unlock()
	if e != nil {
		return e
	}
	for _, part := range parts {
		e = member("runtime/"+part.info.Name(), func(w io.Writer) error {
			f, p, e := checkedLog(part.path, os.O_RDONLY)
			if e != nil {
				return e
			}
			defer f.Close()
			if p.id != part.id || p.info.Size() < part.info.Size() {
				return errLogChanged
			}
			_, e = io.CopyN(w, f, part.info.Size())
			return e
		})
		if e != nil {
			return e
		}
	}
	counts["runtime_files"] = len(parts)
	manifest["files"], manifest["finished_at"] = files, time.Now().Unix()
	w, e := z.Create("manifest.json")
	if e != nil {
		return e
	}
	if e = json.NewEncoder(w).Encode(manifest); e != nil {
		return e
	}
	return z.Close()
}

// exportLogs completes the archive before streaming JSON so failed builds never return a partial ZIP.
func (s *Server) exportLogs(w http.ResponseWriter, r *http.Request) {
	if !downloadReady(w, r) {
		return
	}
	only, _ := strconv.ParseBool(r.URL.Query().Get("runtime_only"))
	if !s.logs.exporting.TryLock() {
		fail(w, 409, "export_busy")
		return
	}
	defer s.logs.exporting.Unlock()
	if !only && !s.events.Barrier(r.Context()) {
		fail(w, 503, "audit unavailable")
		return
	}
	f, e := os.CreateTemp("", "sg-log-*.zip")
	if e != nil {
		fail(w, 503, "archive unavailable")
		return
	}
	defer os.Remove(f.Name())
	defer f.Close()
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	if e = s.logArchive(ctx, f, only); e != nil {
		switch {
		case errors.Is(e, errLogLimit):
			fail(w, 413, errLogLimit.Error())
		case errors.Is(e, errLogChanged):
			fail(w, 409, errLogChanged.Error())
		default:
			fail(w, 503, "archive unavailable")
		}
		return
	}
	if _, e = f.Seek(0, 0); e != nil {
		fail(w, 503, "archive unavailable")
		return
	}
	current(r).action = "audit_export"
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Audit-Consistent", "true")
	w.Header().Set("Cache-Control", "no-store")
	fmt.Fprintf(w, `{"filename":"scrcpygate-logs-%s.zip","encoding":"base64","content":"`, map[bool]string{true: "runtime", false: "full"}[only])
	enc := base64.NewEncoder(base64.StdEncoding, w)
	if _, e = io.Copy(enc, f); e == nil && enc.Close() == nil {
		io.WriteString(w, `"}`)
	}
}
