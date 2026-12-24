package api

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	maxmind "github.com/oschwald/maxminddb-golang/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// geoFixture encodes an empty one-node MMDB and current metadata for offline activation tests.
func geoFixture(epoch int64) []byte {
	b := append([]byte{0, 0, 1, 0, 0, 1}, make([]byte, 16)...)
	b = append(b, []byte("\xab\xcd\xefMaxMind.com")...)
	b = append(b, 0xe9)
	str := func(s string) { b = append(b, 0x40+byte(len(s))); b = append(b, s...) }
	str("binary_format_major_version")
	b = append(b, 0xa1, 2)
	str("binary_format_minor_version")
	b = append(b, 0xa0)
	str("build_epoch")
	b = append(b, 4, 2)
	b = binary.BigEndian.AppendUint32(b, uint32(epoch))
	str("database_type")
	str("GeoLite2-Country")
	str("description")
	b = append(b, 0xe1)
	str("en")
	str("test")
	str("ip_version")
	b = append(b, 0xa1, 4)
	str("languages")
	b = append(b, 1, 4)
	str("en")
	str("node_count")
	b = append(b, 0xc1, 1)
	str("record_size")
	b = append(b, 0xa1, 24)
	return b
}

// TestGeoInstallation checks raw/archive uploads, monotonic upgrades, backup and active-policy deletion.
func TestGeoInstallation(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("GEO_DATABASE_DIR", dir)
	s, db := fixture(t)
	sid, k := adminSession(t, s)
	now := time.Now().Unix()
	data := geoFixture(now)
	reader, e := maxmind.OpenBytes(data)
	if e != nil {
		t.Fatal(e)
	}
	defer reader.Close()
	if e = reader.Verify(); e != nil {
		t.Fatal(e)
	}
	upload := func(content []byte, format string, status int, code string) {
		t.Helper()
		r := httptest.NewRequest("POST", "http://localhost/api/admin/geo/upload?edition=GeoLite2-Country&format="+format, bytes.NewReader(content))
		r.Header.Set("Content-Type", "application/octet-stream")
		r.Header.Set("X-CSRF-Token", k)
		r.AddCookie(&http.Cookie{Name: "wsid", Value: sid})
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("X-Geo-Update-Error") != code {
			t.Fatal(w.Code, w.Header(), w.Body)
		}
	}
	upload([]byte("invalid"), "mmdb", 400, "database_invalid")
	upload(geoFixture(now-40*86400), "mmdb", 400, "database_expired")
	upload(data, "mmdb", 200, "")
	upload(geoFixture(now-1), "mmdb", 400, "database_older")
	var buf bytes.Buffer
	z := gzip.NewWriter(&buf)
	tw := tar.NewWriter(z)
	updated := geoFixture(now + 1)
	tw.WriteHeader(&tar.Header{Name: "subdir/GeoLite2-Country.mmdb", Size: int64(len(updated)), Mode: 0600})
	tw.Write(updated)
	tw.Close()
	z.Close()
	upload(buf.Bytes(), "tar.gz", 200, "")
	file := filepath.Join(dir, "GeoLite2-Country.mmdb")
	if old, e := os.ReadFile(file + ".bak"); e != nil || !bytes.Equal(old, data) {
		t.Fatal("backup", e)
	}
	if _, e = db.Exec("CREATE TRIGGER geo_hold BEFORE UPDATE ON settings WHEN NEW.key='_geo_update_state' BEGIN SELECT RAISE(ABORT,'hold'); END"); e != nil {
		t.Fatal(e)
	}
	upload(geoFixture(now+2), "mmdb", 503, "state_persist_failed")
	if b, e := os.ReadFile(file); e != nil || !bytes.Equal(b, updated) {
		t.Fatal("activation rollback", e)
	}
	if _, e = db.Exec("DROP TRIGGER geo_hold"); e != nil {
		t.Fatal(e)
	}
	if e = db.Save(map[string]string{"geo_mode": "enforce", "geo_allow_cidrs": "192.0.2.0/24"}); e != nil {
		t.Fatal(e)
	}
	const url = "/api/admin/geo/databases/GeoLite2-Country"
	if w := call(s, "DELETE", url, "", sid, k); w.Code != 409 {
		t.Fatal("in use", w.Code)
	}
	if e = db.Save(map[string]string{"geo_mode": "off"}); e != nil {
		t.Fatal(e)
	}
	if w := call(s, "DELETE", url, "", sid, k); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	for _, path := range []string{file, file + ".bak"} {
		if _, e := os.Stat(path); !os.IsNotExist(e) {
			t.Fatal("still present", path)
		}
	}
}
