package api

import (
	"github.com/go-chi/chi/v5"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestRouteInventory compares exact method patterns, including mounts and WebSocket upgrades.
// A dynamic detail route must not hide a missing static endpoint in this report.
func TestRouteInventory(t *testing.T) {
	s, _ := fixture(t)
	actual := map[string]bool{}
	e := chi.Walk(s.Mux, func(method, path string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		actual[method+" "+path] = true
		return nil
	})
	if e != nil {
		t.Fatal(e)
	}
	read := func(name string) string {
		raw, e := os.ReadFile(filepath.Join("..", "..", "..", "tools", name))
		if e != nil {
			t.Fatal(e)
		}
		return strings.TrimSpace(strings.ReplaceAll(string(raw), "\r", ""))
	}
	var missing []string
	for _, line := range strings.Split(read("routes-v1.txt"), "\n") {
		methods, path, _ := strings.Cut(line, " ")
		path = strings.Replace(path, "{path:path}", "*", 1)
		if methods == "MOUNT" {
			methods = "GET"
			path += "/*"
		} else if methods == "WS" {
			methods = "GET"
		}
		for _, method := range strings.Split(methods, ",") {
			key := method + " " + path
			if !actual[key] {
				missing = append(missing, key)
			}
		}
	}
	t.Logf("Unported method patterns: %d\n%s", len(missing), strings.Join(missing, "\n"))
	if strings.Join(missing, "\n") != read("routes-go-pending.txt") {
		t.Fatal("Go route coverage changed")
	}
}
