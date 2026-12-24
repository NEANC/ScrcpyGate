package alas

import (
	"strings"
	"testing"
)

// TestPanelPolicy verifies that only callbacks actually issued to this tab can be invoked.
func TestPanelPolicy(t *testing.T) {
	p := &Panel{Name: "Demo", Device: "dev_a", Context: "context"}
	raw := []byte(`[{"command":"output","spec":{"type":"buttons","buttons":[{"label":"Overview","callback_id":"nav"},{"label":"启动","callback_id":"run"},{"label":"管理","callback_id":"manage"},{"label":"Other","config":"Other","callback_id":"bad"}]}},{"command":"input_group","task_id":"form","spec":{"inputs":[{"name":"Colour"}]}}]`)
	b, ok := p.Downstream(raw)
	if !ok || !strings.Contains(string(b), "nav") || strings.Contains(string(b), "Other") || strings.Contains(string(b), "manage") {
		t.Fatal(ok, string(b))
	}
	nav := []byte(`{"event":"callback","task_id":"nav","data":0}`)
	if !p.Upstream(nav) {
		t.Fatal("navigation blocked")
	}
	for _, bad := range []string{`{"event":"callback","task_id":"manage"}`, `{"event":"callback","task_id":"run"}`, `{"event":"callback","task_id":"missing"}`, `{"event":"from_submit","task_id":"form","data":{"Colour":"blue"}}`, `{"event":"callback","task_id":"nav","data":{"config":"Other"}}`, `{"event":"callback","task_id":"nav","task_id":"run"}`, `{"command":"run"}`} {
		if p.Upstream([]byte(bad)) {
			t.Fatal("forbidden event accepted", bad)
		}
	}
	p.Downstream([]byte(`{"command":"output","spec":{"style":"--aside-Other--","buttons":[{"callback_id":"switch","label":"Other"}]}}`))
	if p.Upstream([]byte(`{"event":"callback","task_id":"switch"}`)) {
		t.Fatal("hidden config callback remained usable")
	}
	editor := &Panel{Name: "Demo", Run: true, Edit: true}
	if editor.Upstream(nav) {
		t.Fatal("cross-tab capability")
	}
	editor.Downstream(raw)
	if !editor.Upstream([]byte(`{"event":"callback","task_id":"run"}`)) || !editor.Upstream([]byte(`{"event":"from_submit","task_id":"form","data":{"Colour":"blue"}}`)) {
		t.Fatal("allowed event dropped")
	}
	if editor.Upstream([]byte(`{"event":"from_submit","task_id":"form","data":{"Extra":"x"}}`)) {
		t.Fatal("unregistered field")
	}
	html, e := p.HTML([]byte(`<html><head><link href="/css/a.css"></head><body>10.0.0.1:5555<script src="https://cdn.jsdelivr.net/gh/p/PyWebIO-assets@v1.8.4/js/main.js"></script></body></html>`))
	for _, want := range []string{"/alas/embed/proxy/css/a.css?", "/alas/embed/proxy/js/main.js?", "sg_ctx=context", "device_id=dev_a", "data-scrcpygate-alas-bind", "data-scrcpygate-alas-ready", `var readOnly = true`} {
		if e != nil || !strings.Contains(string(html), want) || strings.Contains(string(html), "5555") {
			t.Fatal(want, e)
		}
	}
}
