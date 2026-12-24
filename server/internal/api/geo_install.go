package api

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/go-chi/chi/v5"
	maxmind "github.com/oschwald/maxminddb-golang/v2"
)

const geoState = "_geo_update_state"
const maxGeoUpload = 256 << 20
const maxGeoArchive = 128 << 20

// geoStateRead preserves prior per-edition receipts and the rolling daily attempt counters.
func (s *Server) geoStateRead() M {
	var state M
	if json.Unmarshal([]byte(s.db.Setting(geoState, "{}")), &state) != nil || state == nil {
		return M{}
	}
	return state
}

// saveGeoState stores public metadata only, never a URL or the license.
func (s *Server) saveGeoState(state M) error {
	raw, e := json.Marshal(state)
	if e != nil {
		return e
	}
	return s.db.Save(map[string]string{geoState: string(raw)})
}

// geoPaths checks the operator-controlled directory and both managed file names before any mutation.
func (s *Server) geoPaths(edition string) (string, string) {
	if !slices.Contains(editions, edition) {
		return "", "download_editions_invalid"
	}
	dir := s.geoDirectory()
	if e := os.MkdirAll(dir, 0700); e != nil {
		return "", "update_io_failed"
	}
	if info, e := os.Lstat(dir); e != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", "database_path_unsafe"
	}
	target := filepath.Join(dir, edition+".mmdb")
	for _, file := range []string{target, target + ".bak"} {
		st, e := os.Lstat(file)
		if os.IsNotExist(e) {
			continue
		}
		if e != nil || !st.Mode().IsRegular() {
			return "", "database_path_unsafe"
		}
	}
	return target, ""
}

// inspectGeo verifies the complete MMDB tree once on import. Polling only reads metadata.
func inspectGeo(file, edition string, verify bool) (int64, string) {
	db, e := maxmind.Open(file)
	if e != nil {
		return 0, "database_invalid"
	}
	defer db.Close()
	kind := db.Metadata.DatabaseType
	if kind != edition && kind != strings.Replace(edition, "GeoLite2", "GeoIP2", 1) {
		return 0, "unexpected_database_type"
	}
	epoch := int64(db.Metadata.BuildEpoch)
	now := time.Now().Unix()
	if epoch < now-30*86400 || epoch > now+86400 {
		return epoch, "database_expired"
	}
	if verify && db.Verify() != nil {
		return 0, "database_invalid"
	}
	return epoch, ""
}

// geoInventory shows only the two managed editions and their optional backups.
func (s *Server) geoInventory(meta, state M) []M {
	out := []M{}
	sources, _ := state["edition_sources"].(M)
	for _, ed := range editions {
		name := ed + ".mmdb"
		target := filepath.Join(s.geoDirectory(), name)
		var backup int64
		if info, e := os.Lstat(target + ".bak"); e == nil && info.Mode().IsRegular() {
			backup = info.Size()
		}
		item := M{"edition": ed, "backup_size_bytes": backup, "source": "external", "active": meta["file"] == name, "size_bytes": 0, "epoch": 0, "error": "backup_only"}
		if info, e := os.Lstat(target); e == nil && info.Mode().IsRegular() {
			item["modified_ts"], item["size_bytes"] = info.ModTime().Unix(), info.Size()
			item["epoch"], item["error"] = inspectGeo(target, ed, false)
			if v, ok := sources[ed].(M); ok && v["source"] != nil {
				item["source"] = v["source"]
			}
		} else if backup == 0 {
			continue
		}
		out = append(out, item)
	}
	return out
}

// extractGeo streams only the requested regular member and never uses a client path on disk.
func extractGeo(source io.Reader, dest io.Writer, edition string) (int64, string) {
	gz, e := gzip.NewReader(source)
	if e != nil {
		return 0, "archive_unreadable"
	}
	defer gz.Close()
	expanded := io.LimitedReader{R: gz, N: 2*maxGeoUpload + 1}
	tr := tar.NewReader(&expanded)
	var size int64
	for i := 0; ; i++ {
		header, e := tr.Next()
		if e == io.EOF {
			break
		}
		if e != nil {
			return 0, "archive_unreadable"
		}
		if i >= 128 || header.Size > 2*maxGeoUpload {
			return 0, "archive_too_large"
		}
		if header.Typeflag != tar.TypeReg || !strings.EqualFold(path.Base(strings.ReplaceAll(header.Name, "\\", "/")), edition+".mmdb") {
			continue
		}
		if size != 0 || header.Size <= 0 || header.Size > maxGeoUpload {
			return 0, "archive_unreadable"
		}
		size, e = io.Copy(dest, tr)
		if e != nil || size != header.Size {
			return 0, "archive_unreadable"
		}
	}
	if _, e = io.Copy(io.Discard, &expanded); e != nil {
		return 0, "archive_unreadable"
	}
	if expanded.N <= 0 {
		return 0, "archive_too_large"
	}
	if size == 0 {
		return 0, "archive_missing_database"
	}
	return size, ""
}

// installGeo keeps the previous database until both the new reader and its persisted receipt are valid.
func (s *Server) installGeo(src io.Reader, edition, source string, archive bool, expected int64, digest string, state M) (M, string) {
	target, code := s.geoPaths(edition)
	if code != "" {
		return nil, code
	}
	tmp, e := os.CreateTemp(filepath.Dir(target), ".geo-*.tmp")
	if e != nil {
		return nil, "update_io_failed"
	}
	defer os.Remove(tmp.Name())
	hash := sha256.New()
	dest := io.MultiWriter(tmp, hash)
	var size int64
	if archive {
		limited := io.LimitedReader{R: src, N: maxGeoArchive + 1}
		size, code = extractGeo(&limited, dest, edition)
		if limited.N <= 0 {
			code = "download_too_large"
		}
	} else {
		size, e = io.Copy(dest, io.LimitReader(src, maxGeoUpload+1))
		if e != nil {
			code = "update_io_failed"
		} else if size > maxGeoUpload {
			code = "download_too_large"
		}
	}
	if code == "" && tmp.Sync() != nil {
		code = "update_io_failed"
	}
	if tmp.Close() != nil && code == "" {
		code = "update_io_failed"
	}
	if code != "" {
		return nil, code
	}
	sum := fmt.Sprintf("%x", hash.Sum(nil))
	if size == 0 {
		return nil, "empty_database"
	}
	if expected > 0 && expected != size || digest != "" && !strings.EqualFold(digest, sum) {
		return nil, "download_size_mismatch"
	}
	epoch, code := inspectGeo(tmp.Name(), edition, true)
	if code != "" {
		return nil, code
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	previous, e := os.Lstat(target)
	same := false
	if e == nil {
		if !previous.Mode().IsRegular() {
			return nil, "database_path_unsafe"
		}
		old, _ := inspectGeo(target, edition, false)
		if old > epoch {
			return nil, "database_older"
		}
		if previous.Size() == size {
			file, e := os.Open(target)
			if e != nil {
				return nil, "update_io_failed"
			}
			hash.Reset()
			_, e = io.Copy(hash, file)
			file.Close()
			if e != nil {
				return nil, "update_io_failed"
			}
			same = fmt.Sprintf("%x", hash.Sum(nil)) == sum
		}
	} else if !os.IsNotExist(e) {
		return nil, "update_io_failed"
	}
	backup := target + ".bak"
	if same {
		now := time.Now()
		if os.Chtimes(target, now, now) != nil {
			return nil, "update_io_failed"
		}
	} else {
		if previous != nil {
			staging := target + "." + storage.Token(12) + ".tmp"
			if os.Link(target, staging) != nil {
				return nil, "update_io_failed"
			}
			defer os.Remove(staging)
			if os.Rename(staging, backup) != nil {
				return nil, "update_io_failed"
			}
		}
		if os.Rename(tmp.Name(), target) != nil {
			return nil, "update_io_failed"
		}
	}
	active, meta := s.openGeo()
	if active != nil {
		active.Close()
	}
	if active == nil || meta["file"] != filepath.Base(target) {
		code = "database_load_failed"
	} else {
		now := time.Now().Unix()
		for name, value := range map[string]M{"edition_sources": {"source": source, "installed_ts": now, "epoch": epoch}, "edition_receipts": {"local": M{"size": size, "sha256": sum}, "remote": M{}}} {
			entries, _ := state[name].(M)
			if entries == nil {
				entries = M{}
			}
			entries[edition] = value
			state[name] = entries
		}
		state["database_epoch"], state["database_size_bytes"] = epoch, size
		if source == "upload" {
			state["job_state"], state["last_success_ts"], state["last_error"], state["last_error_ts"] = "completed", now, "", 0
		}
		if s.saveGeoState(state) != nil {
			code = "state_persist_failed"
		}
	}
	if code != "" {
		switch {
		case same:
			e = os.Chtimes(target, previous.ModTime(), previous.ModTime())
		case previous != nil:
			e = os.Rename(backup, target)
		default:
			e = os.Remove(target)
		}
		if e != nil {
			return nil, "database_restore_failed"
		}
		return nil, code
	}
	return M{"ok": true, "unchanged": same, "edition": edition, "size_bytes": size, "sha256": sum, "database_epoch": epoch}, ""
}

// deleteGeo stages both files and restores them if the metadata transaction fails.
func (s *Server) deleteGeo(edition string, state M) (M, string) {
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	target, code := s.geoPaths(edition)
	if code != "" {
		return nil, code
	}
	if !s.cfg.Bool("GEO_ENFORCE_DISABLED", false) && s.geoPolicy(nil)["geo_mode"] == "enforce" {
		reader, meta := s.openGeo()
		if reader != nil {
			reader.Close()
		}
		if meta["file"] == filepath.Base(target) {
			return nil, "database_in_use"
		}
	}
	moved := map[string]string{}
	for _, file := range []string{target, target + ".bak"} {
		temp := file + "." + storage.Token(12) + ".recovery"
		e := os.Rename(file, temp)
		if os.IsNotExist(e) {
			continue
		}
		if e != nil {
			code = "update_io_failed"
			break
		}
		moved[file] = temp
	}
	if code == "" && len(moved) == 0 {
		return nil, "database_not_found"
	}
	if code == "" {
		for _, field := range []string{"edition_sources", "edition_receipts"} {
			if d, ok := state[field].(M); ok {
				delete(d, edition)
			}
		}
		state["job_state"], state["database_epoch"], state["database_size_bytes"] = "idle", 0, 0
		if s.saveGeoState(state) != nil {
			code = "state_persist_failed"
		}
	}
	var size int64
	pending := false
	for file, temp := range moved {
		if code != "" {
			if os.Rename(temp, file) != nil {
				code = "database_restore_failed"
			}
			continue
		}
		if info, e := os.Stat(temp); e != nil || os.Remove(temp) != nil {
			pending = true
		} else {
			size += info.Size()
		}
	}
	if code != "" {
		return nil, code
	}
	return M{"ok": true, "edition": edition, "removed_bytes": size, "cleanup_pending": pending}, ""
}

// geoFiles authorizes before streaming and shares the updater lock for the entire transfer.
func (s *Server) geoFiles(w http.ResponseWriter, r *http.Request) {
	if !s.geoMu.TryLock() {
		geoFail(w, 409, "update_in_progress")
		return
	}
	defer s.geoMu.Unlock()
	var result M
	var code string
	state := s.geoStateRead()
	if r.Method == "DELETE" {
		current(r).action = "geo_database_delete"
		result, code = s.deleteGeo(chi.URLParam(r, "edition"), state)
	} else {
		current(r).action = "geo_database_import"
		q := r.URL.Query()
		format := q.Get("format")
		if format != "" && format != "mmdb" && format != "tar.gz" {
			geoFail(w, 400, "invalid_format")
			return
		}
		typ, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if typ != "application/octet-stream" {
			geoFail(w, 415, "invalid_content_type")
			return
		}
		archive := format == "tar.gz"
		if r.ContentLength > maxGeoUpload || archive && r.ContentLength > maxGeoArchive {
			geoFail(w, 413, "download_too_large")
			return
		}
		ctrl := http.NewResponseController(w)
		_ = ctrl.SetReadDeadline(time.Now().Add(10 * time.Minute))
		defer ctrl.SetReadDeadline(time.Time{})
		result, code = s.installGeo(r.Body, q.Get("edition"), "upload", archive, 0, "", state)
	}
	if code != "" {
		status := 400
		switch code {
		case "database_not_found":
			status = 404
		case "database_in_use", "database_path_unsafe":
			status = 409
		case "download_too_large":
			status = 413
		case "state_persist_failed", "database_restore_failed", "update_io_failed":
			status = 503
		}
		geoFail(w, status, code)
		return
	}
	reply(w, 200, result)
}
