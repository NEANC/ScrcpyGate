package web

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
)

// TestVisibility prevents a stale session from mounting privileged components.
func TestVisibility(t *testing.T) {
	for _, c := range []struct {
		path, role string
		must       bool
		dest       string
	}{
		{"/login", "user", false, "/"},
		{"/logs", "user", false, "/"},
		{"/admin", "admin", true, "/mirror?password_change=1"},
		{"/quality?group=logs", "user", false, "/"},
		{"/push", "", false, "/login"},
	} {
		w := httptest.NewRecorder()
		new(Pages).Serve(w, httptest.NewRequest("GET", c.path, nil), c.role, "private", c.must)
		if w.Code != 302 || w.Header().Get("Location") != c.dest || strings.Contains(w.Body.String(), "private") {
			t.Fatalf("%+v: %d %s", c, w.Code, w.Body)
		}
	}
}

// TestSiteConfiguration covers language preference, executable markup and options changed at runtime.
func TestSiteConfiguration(t *testing.T) {
	cfg := new(config.Config)
	if err := cfg.Apply([]byte(`{"login_notice":"</script><img src=x>","site_title":"X & Y","show_version":false,"REMEMBER_ENABLED":false}`)); err != nil {
		t.Fatal(err)
	}
	p, err := Load("../../..", cfg)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/login", nil)
	r.AddCookie(&http.Cookie{Name: "scrcpygate_locale", Value: "en-US"})
	w := httptest.NewRecorder()
	p.Serve(w, r, "", "", false)
	html := w.Body.String()
	for _, part := range []string{`lang="en-US"`, `"remember":false`, `"version":""`, `X &amp; Y`, `\u003c/script\u003e`} {
		if !strings.Contains(html, part) {
			t.Fatal(part, html)
		}
	}
	if strings.Contains(html, "<img") || strings.Count(html, "</script>") != 2 {
		t.Fatal(html)
	}
}
