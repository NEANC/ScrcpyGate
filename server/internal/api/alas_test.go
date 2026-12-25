package api

import (
	"encoding/json"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestRuntimeCandidates models a domain whose first web endpoint does not run the companion.
func TestRuntimeCandidates(t *testing.T) {
	if got := strings.Join(alas.Candidates("demo.test"), ","); got != "http://demo.test:80,https://demo.test:443,http://demo.test:22267" {
		t.Fatal(got)
	}
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Alas-Gyre-Token") != "" {
			t.Error("credential at unrelated endpoint")
		}
		http.NotFound(w, r)
	}))
	defer first.Close()
	second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Alas-Gyre-Token") != "example" {
			w.WriteHeader(401)
			return
		}
		fmt.Fprint(w, `{"ok":true,"overlay":true}`)
	}))
	defer second.Close()
	s, db := fixture(t)
	if e := db.Provision(); e != nil {
		t.Fatal(e)
	}
	urls := []string{first.URL, second.URL}
	result := s.connectRuntime(t.Context(), urls, "example", map[string]string{})
	if result["ok"] != true || db.Setting("alas_base_url", "") != second.URL {
		t.Fatal(result)
	}
	if got := probeRuntime(t.Context(), urls, first.URL, "example"); got["state"] != "token_missing" {
		t.Fatal("saved credential changed target", got)
	}
}

// TestRemoteSetup covers both the remote setup wizard and legacy settings editor.
func TestRemoteSetup(t *testing.T) {
	s, db := fixture(t)
	if e := db.Provision(); e != nil {
		t.Fatal(e)
	}
	sid, csrf := adminSession(t, s)
	const base = "/api/admin/alas"
	var result M
	w := call(s, "GET", base, "", sid, "")
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result["settings"].(M)["token_key"] == nil || result["status"].(M)["settings"] == nil || len(result["bindings"].([]any)) != 1 {
		t.Fatal("missing unbound user or ALAS status")
	}
	key := result["settings"].(M)["token_key"].(M)
	if len(key) != 3 || key["source"] != "file" || key["valid"] != true || result["bindings"].([]any)[0].(M)["config_name"] != "" {
		t.Fatal("invalid redacted key state or binding")
	}
	var leaked atomic.Bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Alas-Gyre-Token") != "" {
			leaked.Store(true)
		}
		fmt.Fprint(w, `{"ok":true,"overlay":true}`)
	}))
	defer other.Close()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Alas-Gyre-Token") != "private-demo" {
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/api/gyre/health":
			fmt.Fprint(w, `{"ok":true,"overlay":true,"version":"1.0.0","private":"private-demo"}`)
		case "/api/gyre/configs":
			fmt.Fprint(w, `{"configs":["basic","basic","../invalid","template-hidden"]}`)
		case "/api/gyre/config":
			if r.Method == "PUT" {
				w.WriteHeader(409)
				return
			}
			fmt.Fprint(w, `{"config":"basic","data":{"language":"zh"}}`)
		case "/api/gyre/status":
			fmt.Fprint(w, `{"config":"basic","status":"idle","task":""}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer up.Close()
	for _, tc := range []struct {
		method, path, data string
		code               int
		want               string
	}{
		{"GET", "/setup", "", 200, `"initial":true`},
		{"POST", "/setup", fmt.Sprintf(`{"action":"connect","url":%q,"token":"private-demo"}`, other.URL), 200, `"state":"unprotected"`},
		{"POST", "/setup", fmt.Sprintf(`{"action":"connect","url":%q,"token":"private-demo"}`, up.URL), 200, `"state":"connected"`},
		{"GET", "/setup", "", 200, `"initial":false`},
		{"POST", "/check", `{}`, 200, `"runtime_version":"1.0.0"`},
		{"POST", "/check", fmt.Sprintf(`{"base_url":%q}`, other.URL), 200, `"ok":false`},
		{"GET", "/configs", "", 200, `"runtime_configs":["basic"]`},
		{"GET", "/config?config=basic", "", 200, `"language":"zh"`},
		{"PUT", "/config", `{"source":"basic","data":{}}`, 200, `"status_code":409`},
		{"PUT", "", fmt.Sprintf(`{"base_url":%q}`, other.URL), 400, ""},
		{"PUT", "", `{"api_token":"incorrect"}`, 400, ""},
		{"POST", "/check", `{"base_url":"http://user:xx@localhost"}`, 200, `"state":"invalid_url"`},
	} {
		w := call(s, tc.method, base+tc.path, tc.data, sid, csrf)
		if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.want) || strings.Contains(w.Body.String(), "private-demo") {
			t.Fatalf("%s %s %d %s", tc.method, tc.path, w.Code, w.Body)
		}
	}
	if leaked.Load() {
		t.Fatal("token forwarded to unverified address")
	}
	token, e := db.Unseal("v1:", db.Setting("alas_token", ""))
	if e != nil || token != "private-demo" || db.Setting("alas_base_url", "") != up.URL {
		t.Fatal("credential pair was replaced")
	}
}
