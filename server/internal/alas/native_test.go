package alas

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// TestLiveNative requires a disposable ALAS with alpha and beta pointing at unused local ADB ports.
func TestLiveNative(t *testing.T) {
	base := os.Getenv("SG_ALAS_LAB")
	if base == "" {
		t.Skip("set SG_ALAS_LAB only for an isolated test server")
	}
	c, e := NewClient(base, os.Getenv("SG_ALAS_LAB_PASSWORD"))
	if e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	names, ok := c.Discover(ctx)
	if ok != nil || !slices.Contains(names, "alpha") || !slices.Contains(names, "beta") {
		t.Fatal("catalog", names, ok)
	}

	wrong, _ := NewClient(base, "wrong")
	if _, err := wrong.Discover(ctx); !errors.Is(err, ErrPassword) {
		t.Fatal("bad password accepted", err)
	}
	if _, err := c.open(ctx, "missing"); err == nil {
		t.Fatal("unknown name accepted")
	}
	const key = "Alas_Optimization_ScreenshotInterval"
	read := func(n string) Page {
		p, e := c.Fields(ctx, n, "Alas", TaskAccess{Admin: true})
		if e != nil {
			t.Fatal(n, e)
		}
		return p
	}
	alpha, beta := read("alpha"), read("beta")
	if alpha.Value(key) != 0.3 || beta.Value(key) != 0.3 {
		t.Fatal("unexpected test configuration")
	}
	if _, e = c.Edit(ctx, "alpha", "Alas", TaskAccess{Admin: true}, alpha.Revision, key, 0.25, nil); e != nil {
		t.Fatal(e)
	}
	changed := read("alpha")
	if changed.Value(key) != 0.25 || read("beta").Value(key) != 0.3 {
		t.Fatal("wrong target")
	}
	if _, e = c.Edit(ctx, "alpha", "Alas", TaskAccess{Admin: true}, alpha.Revision, key, 0.23, nil); !errors.Is(e, ErrConflict) {
		t.Fatal("stale write", e)
	}
	if _, e = c.Edit(ctx, "alpha", "Alas", TaskAccess{Admin: true}, changed.Revision, key, 0.3, nil); e != nil {
		t.Fatal(e)
	}
	if read("alpha").Value(key) != 0.3 {
		t.Fatal("restore failed")
	}
	first, e := c.open(ctx, "alpha")
	if e != nil {
		t.Fatal(e)
	}
	old := first.control
	first.close()
	second, e := c.open(ctx, "alpha")
	if e != nil {
		t.Fatal(e)
	}
	defer second.close()
	if old == second.control || second.state == "running" {
		t.Fatal("fresh callback expected")
	}
	if e = second.action(ctx, "start", nil); e != nil {
		t.Fatal(e)
	}
	defer c.Control(context.Background(), "alpha", "stop", nil)
	if second.state != "running" {
		t.Fatal(second.state)
	}
	peer, e := c.open(ctx, "beta")
	if e != nil {
		t.Fatal(e)
	}
	defer peer.close()
	if peer.state == "running" {
		t.Fatal("wrong process")
	}
	if e = second.action(ctx, "stop", nil); e != nil || second.state == "running" {
		t.Fatal("stop", e)
	}
	t.Log("password, catalog, readback, stale revision, reconnect, start, isolation, stop passed")
}

// TestPrivateFields keeps instance credentials and dangerous paths out of user forms.
func TestPrivateFields(t *testing.T) {
	s := session{pins: map[string]string{"Alas_Error_OnePushConfig": "pw", "Main_Scheduler_Enable": "run", "GameManager_GameManager_Account": "x"}, tasks: []Task{{"Alas", "Settings"}, {"Main", "Main"}, {"GameManager", "Tool"}}}
	if got := s.available(TaskAccess{}); len(got) != 1 || got[0].ID != "Main" {
		t.Fatalf("unexpected tasks %v", got)
	}
	p := Page{Revision: "abc", Fields: []Field{{Name: "switch", Type: "checkbox"}, {Name: "level", Type: "select", Options: []Option{{Value: "one"}}}, {Name: "private", Disabled: true, Type: "text"}}}
	for _, k := range []string{"level", "private", "unknown", "switch"} {
		if _, e := p.change("abc", k, "forged"); !errors.Is(e, ErrInvalid) {
			t.Fatal(k, e)
		}
	}
	if v, e := p.change("abc", "switch", false); e != nil || len(v.([]bool)) != 0 {
		t.Fatal(e)
	}
	if _, e := p.change("old", "switch", true); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	p.Status = "running"
	if _, e := p.change("abc", "switch", true); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
}

// TestClearedText verifies that PyWebIO's null readback matches a cleared input, never a missing pin.
func TestClearedText(t *testing.T) {
	s := session{pins: map[string]string{"Alas_name": "callback"}}
	for _, kind := range []string{"text", "textarea"} {
		w := widget{Scope: "#pywebio-scope-group_Emulator", Contents: []widget{{Type: "pin", Input: &Field{Name: "Alas_name", Type: kind}}}}
		f := s.field(w, "Alas")
		if f == nil || f.Value != "" {
			t.Fatalf("cleared %s: %#v", kind, f)
		}
		p := Page{Fields: []Field{*f}}
		if p.Value("missing") != nil {
			t.Fatal("absent fields must remain distinct")
		}
	}
}

// TestScopeSwitch rejects a navigation event for a different instance and ignores unrelated buttons.
func TestScopeSwitch(t *testing.T) {
	s := session{selected: true, name: "alpha"}
	w := widget{Type: "buttons", Scope: "#pywebio-scope-overview-task_Main", Buttons: []button{{Color: "off", Value: float64(0)}}, Callback: "other"}
	if e := s.observe(w); e != nil || s.control != "" {
		t.Fatal("used task button")
	}
	w.Code = "localStorage.setItem(key, value)"
	w.Args.Key = "aside"
	w.Args.Value = "beta"
	if e := s.accept(t.Context(), frame{Command: "run_script", Spec: w}, ""); e == nil {
		t.Fatal("selection changed")
	}
}

// TestLoginForm identifies the native login exchange without treating later dialogs as authentication.
func TestLoginForm(t *testing.T) {
	const login = `{"label":"Please login below.","inputs":[{"label":"","type":"password","placeholder":"PASSWORD","name":"data","auto_focus":true}]}`
	const rename = `{"label":"password","inputs":[{"type":"text","name":"password"}]}`
	for _, tc := range []struct {
		name, spec        string
		challenged, ready bool
		want              error
	}{
		{"webui", login, true, false, ErrPassword},
		{"no challenge", login, false, false, ErrProtocol},
		{"non-login prompt", rename, true, false, ErrProtocol},
		{"empty form", `{}`, true, false, ErrProtocol},
		{"multiple inputs", `{"inputs":[{"type":"password"},{"type":"text"}]}`, true, false, ErrProtocol},
		{"instance text", rename, true, true, nil},
		{"instance password", login, true, true, nil},
		{"passwordless instance", rename, false, true, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var w widget
			if err := json.Unmarshal([]byte(tc.spec), &w); err != nil {
				t.Fatal(err)
			}
			s := session{challenged: tc.challenged, ready: tc.ready, selected: tc.ready}
			err := s.accept(t.Context(), frame{Command: "input_group", Spec: w}, "")
			if !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}
}

// TestWebUIRecoveryEvents follows the selected native instance and ignores task switches and warnings.
func TestWebUIRecoveryEvents(t *testing.T) {
	var observed webUIInstance
	const selectAlpha = `{"command":"run_script","spec":{"code":"localStorage.setItem(key, value)","args":{"key":"aside","value":"alpha"}}}`
	const running = `{"command":"output","spec":{"type":"buttons","scope":"#pywebio-scope-scheduler_btn","callback_id":"new","buttons":[{"color":"off","value":0}]}}`
	const idle = `{"command":"output","spec":{"type":"custom_widget","scope":"#pywebio-scope-header_status","data":{"contents":[{"type":"html","content":"<div class='spinner-border text-secondary'>"}]}}}`
	for _, tc := range []struct {
		raw, name string
		active    bool
	}{
		{running, "", false}, {selectAlpha, "", false},
		{strings.Replace(running, "scheduler_btn", "overview-task_Main", 1), "", false},
		{running, "alpha", true}, {running, "", false},
		{strings.Replace(idle, "text-secondary", "text-warning", 1), "", false},
		{idle, "alpha", false}, {idle, "", false},
		{strings.Replace(selectAlpha, "alpha", "password", 1), "", false},
		{running, "password", true}, {selectAlpha, "", false}, {idle, "", false},
	} {
		name, active := observed.update([]byte(tc.raw))
		if name != tc.name || active != tc.active {
			t.Fatalf("%s: got %s %v", tc.raw, name, active)
		}
	}
}
