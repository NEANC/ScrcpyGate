package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// geoSourceStub is an in-memory bounded release server, with no DNS resolution or network.
type geoSourceStub func(*http.Request) *http.Response

// RoundTrip serves a deterministic release or an MMDB from the current test.
func (f geoSourceStub) RoundTrip(r *http.Request) (*http.Response, error) { return f(r), nil }

// TestGeoUpdater checks server-side throttling and release verification without a network.
func TestGeoUpdater(t *testing.T) {
	t.Setenv("GEO_UPDATE_ENABLED", "true")
	t.Setenv("GEO_DATABASE_DIR", t.TempDir())
	s, db := fixture(t)
	sid, k := adminSession(t, s)
	if e := db.Save(map[string]string{"_geo_update_state": fmt.Sprintf(`{"last_attempt_ts":%d}`, time.Now().Unix())}); e != nil {
		t.Fatal(e)
	}
	w := call(s, "POST", "/api/admin/geo/check", "{}", sid, k)
	if w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatal(w.Code, w.Body)
	}
	t.Setenv("GEO_UPDATE_ENABLED", "false")
	if w = call(s, "POST", "/api/admin/geo/check", "{}", sid, k); w.Code != 409 {
		t.Fatal(w.Code)
	}
	raw := geoFixture(time.Now().Unix())
	digest := fmt.Sprintf("%x", sha256.Sum256(raw))
	const download = "https://github.com/P3TERX/GeoLite.mmdb/releases/download/test/GeoLite2-Country.mmdb"
	client := &http.Client{Transport: geoSourceStub(func(r *http.Request) *http.Response {
		if r.Header.Get("Authorization") != "" {
			t.Fatal("unexpected credentials")
		}
		var body io.Reader
		switch r.URL.String() {
		case "https://api.github.com/repos/P3TERX/GeoLite.mmdb/releases/latest":
			body = strings.NewReader(fmt.Sprintf(`{"tag_name":"test","assets":[{"id":2,"name":"GeoLite2-Country.mmdb","browser_download_url":"%s","size":%d,"digest":"sha256:%s"}]}`, download, len(raw), digest))
		case download:
			body = bytes.NewReader(raw)
		default:
			t.Fatal("unexpected destination")
		}
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(body), Request: r}
	})}
	fetch := func() string {
		return s.fetchGeo(context.Background(), client, geoPair{}, "github", "GeoLite2-Country", M{})
	}
	if code := fetch(); code != "" {
		t.Fatal(code)
	}
	if s.geoBytes.Load() != int64(len(raw)) || s.geoSize.Load() != int64(len(raw)) {
		t.Fatal("missing transfer progress")
	}
	limited := &http.Client{Transport: geoSourceStub(func(r *http.Request) *http.Response {
		return &http.Response{StatusCode: 429, Body: http.NoBody, Request: r}
	})}
	state := M{}
	_, code := geoGET(t.Context(), limited, geoRelease, geoPair{}, state)
	if detail := state["last_http_error"].(M); code != "upstream_rate_limited" || len(detail) != 3 || detail["status"] != 429 || detail["endpoint"] != "github" {
		t.Fatal("unexpected error details")
	}
	digest = strings.Repeat("0", 64)
	if code := fetch(); code != "download_size_mismatch" {
		t.Fatal("digest", code)
	}
}
