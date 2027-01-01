package api

import (
	"net/http"
	"strconv"
	"strings"
)

const webDistributionSetting = "web_distribution_enabled"

// Load once before accepting requests. An existing installation has no row and serves pages.
// A failed read or an invalid value leaves authenticated client recovery available.
func (s *Server) loadWebDistribution() {
	var value string
	err := s.db.QueryRow("SELECT COALESCE((SELECT value FROM settings WHERE key=?), 'true')", webDistributionSetting).Scan(&value)
	s.webDisabled.Store(err != nil || value != "true")
}

// Only the dedicated, authenticated admin action can change the delivery mode.
// Retention updates, legacy clients and configuration imports cannot overwrite it.
func (s *Server) setWebDistribution(w http.ResponseWriter, r *http.Request) {
	var input M
	if !body(w, r, &input) {
		return
	}
	enabled, ok := input["enabled"].(bool)
	if !ok || len(input) != 1 {
		fail(w, 400, "expected a boolean enabled flag")
		return
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	if err := s.db.Save(map[string]string{webDistributionSetting: strconv.FormatBool(enabled)}); err != nil {
		fail(w, 503, "settings unavailable")
		return
	}
	s.webDisabled.Store(!enabled)
	current(r).action = "web_distribution_disabled"
	if enabled {
		current(r).action = "web_distribution_enabled"
	}
	reply(w, 200, M{"enabled": enabled})
}

// The sandboxed ALAS page and its ticket-based socket live under /api/.
// Native ALAS endpoints keep their normal per-account checks.
func dataRoute(r *http.Request) bool {
	path := r.URL.Path
	return strings.HasPrefix(path, "/ws/") || strings.HasPrefix(path, "/api/") && !strings.HasPrefix(path, webUIPath)
}
