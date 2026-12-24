package alas

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
)

// TestNetworkPolicy checks mixed DNS answers, domain overrides, redirects and oversized bodies.
func TestNetworkPolicy(t *testing.T) {
	t.Setenv("ALAS_ALLOWED_CIDRS", "")
	t.Setenv("ALAS_ALLOWED_HOSTS", "")
	private := netip.MustParseAddr("10.0.0.1")
	mixed := []netip.Addr{private, netip.MustParseAddr("203.0.113.2")}
	if allowed("host", mixed) || !allowed("host", mixed[:1]) {
		t.Fatal("bad default allowlist")
	}
	t.Setenv("ALAS_ALLOWED_HOSTS", "*.test")
	if allowed("badtest", mixed) || !allowed("sub.test", mixed) {
		t.Fatal("bad hostname restriction")
	}
	for _, url := range []string{"https://user:pw@localhost", "ftp://localhost", "localhost:0", "localhost:88888", "127.0.0.1/?key=x", "localhost/path"} {
		if Candidates(url) != nil {
			t.Fatal(url)
		}
	}
	t.Setenv("ALAS_UPSTREAM_RESPONSE_MAX_BYTES", "65536")
	var redirected atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/gyre/status":
			http.Redirect(w, r, "/else", 302)
		case "/api/gyre/configs":
			w.Write([]byte(`{"configs":["` + strings.Repeat("A", 65536) + `"]}`))
		default:
			redirected.Store(true)
		}
	}))
	defer srv.Close()
	c, e := NewClient(srv.URL, "example")
	if e != nil {
		t.Fatal(e)
	}
	if data, code := c.Do(context.Background(), "status", "demo", "", nil); data != nil || code != 302 || redirected.Load() {
		t.Fatal("redirect", code)
	}
	if data, code := c.Do(context.Background(), "configs", "", "", nil); data != nil || code != 502 {
		t.Fatal("body limit", code)
	}
	t.Setenv("ALAS_ALLOWED_CIDRS", "10.0.0.0/8")
	if _, e = c.Transport(context.Background()); e == nil {
		t.Fatal("loopback was not authorized")
	}
}
