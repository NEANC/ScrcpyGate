package api

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// TestLogAdministration covers rotation, stale cleanup confirmations, bounded reads and ZIP scope.
func TestLogAdministration(t *testing.T) {
	t.Setenv("LOG_MAX_BYTES", "262144")
	t.Setenv("LOG_EXPORT_MAX_BYTES", "1048576")
	s, db := fixture(t)
	sid, k := adminSession(t, s)
	op := func(method, path, data string, status int) M {
		t.Helper()
		w := call(s, method, "/api/admin/"+path, data, sid, k)
		var m M
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &m) != nil {
			t.Fatal(path, w.Code, w.Body.Len())
		}
		return m
	}
	path := filepath.Join(db.Dir, "webscrcpy.log")
	if e := os.WriteFile(path, bytes.Repeat([]byte("old\n"), 65536), 0600); e != nil {
		t.Fatal(e)
	}
	logger := slog.New(s.RuntimeHandler())
	logger.Warn("test warning", slog.Group("input", "token", "private-value"))
	logger.Info("target https://localhost/?token=private-value")
	logger.Error("queue unavailable")
	out := op("GET", "runtime-logs?min_severity=error", "", 200)
	if len(out["entries"].([]any)) != 1 || strings.Contains(out["raw_text"].(string), "private-value") {
		t.Fatal("log filter")
	}
	meta := out["meta"].(M)
	if meta["scanned_lines"] != float64(3) || meta["file_active"] != true || meta["format"] != "json" || meta["parsed_entries"] != float64(3) {
		t.Fatal("missing log diagnostics", meta)
	}
	if meta["severity_counts"].(M)["warning"] != float64(1) || meta["format_counts"].(M)["json"] != float64(3) || meta["audit_queue"].(M)["running"] != true || meta["facets"].(M)["loggers"].([]any)[0].(M)["count"] != float64(1) {
		t.Fatal("filters changed sample statistics", meta)
	}
	op("GET", "runtime-logs?segment=1&end=5&identity=stale", "", 422)
	info := op("GET", "logs/storage", "", 200)
	if info["rotated_count"] != float64(1) || info["active_bytes"] == float64(0) {
		t.Fatal(info)
	}
	for _, tc := range []struct {
		sid, token string
		code       int
	}{{"", "", 401}, {sid, "", 400}} {
		w := call(s, "POST", "/api/admin/logs/export-full", "{}", tc.sid, tc.token)
		if w.Code != tc.code || w.Header().Get("Content-Disposition") != "" {
			t.Fatalf("unexpected download response %d", w.Code)
		}
	}
	for scope, name := range map[string]string{"": "full", "?runtime_only=true": "runtime"} {
		w := call(s, "POST", "/api/admin/logs/export-full"+scope, "{}", sid, k)
		raw := w.Body.Bytes()
		if w.Code != 200 || w.Header().Get("Content-Type") != "application/zip" ||
			w.Header().Get("Content-Disposition") != `attachment; filename="scrcpygate-logs-`+name+`.zip"` ||
			w.Header().Get("Content-Length") != strconv.Itoa(len(raw)) ||
			w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Audit-Consistent") != "true" {
			t.Fatalf("invalid ZIP response: %d %v", w.Code, w.Header())
		}
		z, e := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
		if e != nil {
			t.Fatal(e)
		}
		names := map[string]bool{}
		for _, f := range z.File {
			names[f.Name] = true
			rd, e := f.Open()
			if e != nil {
				t.Fatal(e)
			}
			v, e := io.ReadAll(rd)
			rd.Close()
			if e != nil || bytes.Contains(v, []byte("private-value")) {
				t.Fatal(f.Name, e)
			}
		}
		if !names["runtime/webscrcpy.log.1"] || !names["manifest.json"] || names["audit.jsonl"] != (scope == "") || names["alerts.jsonl"] || len(names) != map[bool]int{true: 5, false: 3}[scope == ""] {
			t.Fatal(names)
		}
	}
	confirm := func(i M) string { return `{"scope":"rotated","snapshot":"` + i["snapshot"].(string) + `"}` }
	if e := os.WriteFile(path+".2", []byte("more"), 0600); e != nil {
		t.Fatal(e)
	}
	op("POST", "logs/cleanup", confirm(info), 409)
	result := op("POST", "logs/cleanup", confirm(op("GET", "logs/storage", "", 200)), 200)
	if result["removed"] != float64(2) {
		t.Fatal(result)
	}
	if _, e := os.Stat(path); e != nil {
		t.Fatal(e)
	}
	if err := os.WriteFile(path+".3", bytes.Repeat([]byte("x"), 1<<20), 0600); err != nil {
		t.Fatal(err)
	}
	op("POST", "logs/export-full", "{}", 413)
	if err := os.Remove(path + ".3"); err != nil {
		t.Fatal(err)
	}
	if os.Link(path, path+".3") == nil {
		op("POST", "logs/export-full", "{}", 503)
		op("GET", "runtime-logs?segment=3", "", 422)
	}
}
