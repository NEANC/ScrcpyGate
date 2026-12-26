package device

import "context"

// Metrics keeps the endpoint response stable without collecting Android hardware telemetry.
func (m *Manager) Metrics(context.Context, string) map[string]any {
	return map[string]any{"status": "unavailable", "reason": "device_metrics_removed", "cached": false, "sampled_at": nil}
}
