package api

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestTouchWheel rejects background activities, unknown foregrounds and package-name prefixes.
func TestTouchWheel(t *testing.T) {
	for dump, want := range map[string]bool{"mFocusedApp=ActivityRecord{abc u0 com.YoStarJP.AzurLane/.Launcher}": true, "mCurrentFocus=null\nmFocusedApp= com.bilibili.azurlane/.Game": false, "mCurrentFocus= com.bilibili.azurlane.other/.Game": false} {
		if touchWheel(dump) != want {
			t.Fatal(dump)
		}
	}
}

// TestMirrorSockets connects real browser sockets to a loopback scrcpy pair and changes permissions in flight.
func TestMirrorSockets(t *testing.T) {
	t.Setenv("SCRCPY_CODEC_PROBE", "false")
	t.Setenv("SG_RTC_ENABLED", "false")
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	sid, csrf := addViewer(t, s)
	l, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	s.devices.ADB.Dial = func(ctx context.Context, target, socket string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, "tcp", l.Addr().String())
	}
	s.devices.ADB.Run = func(ctx context.Context, args ...string) (string, error) {
		cmd := strings.Join(args, " ")
		switch {
		case strings.Contains(cmd, " forward "):
			t.Error("unexpected ADB forward")
		case strings.Contains(cmd, "app_process"):
			<-ctx.Done()
		}
		return "device", nil
	}
	out := make(chan []byte, 16)
	go func() {
		v, e := l.Accept()
		if e != nil {
			return
		}
		defer v.Close()
		c, e := l.Accept()
		if e != nil {
			return
		}
		defer c.Close()
		v.Write([]byte{128, 0, 0, 0, 0, 0, 5, 0, 0, 0, 2, 208})
		v.Write([]byte{64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 1, 0x67, 0x11, 0, 0, 1, 0x68, 0x22})
		v.Write([]byte{32, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 5, 0, 0, 1, 0x65, 0x80})
		for {
			b := make([]byte, 1)
			if _, e = io.ReadFull(c, b); e != nil {
				return
			}
			if b[0] == 2 {
				b = append(b, make([]byte, 31)...)
				if _, e = io.ReadFull(c, b[1:]); e != nil {
					return
				}
			}
			out <- b
		}
	}()
	w := call(s, "PUT", "/api/admin/devices", `{"address":"test-USB"}`, admin, key)
	var result M
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil {
		t.Fatal(w.Code, w.Body)
	}
	id := result["device_id"].(string)
	pub := db.PublicID(id)
	prefix := "/api/devices/" + pub
	grant := func(view string) {
		t.Helper()
		if w := call(s, "PUT", "/api/admin/permissions", `{"device_id":"`+pub+`","username":"viewer","can_control":true,"can_view":`+view+`}`, admin, key); w.Code != 200 {
			t.Fatal(w.Code, w.Body)
		}
	}
	start := prefix + "/mirror/start"
	if w = call(s, "POST", start, "{}", sid, csrf); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	grant("true")
	w = call(s, "POST", start+"?compact=1", `{"profile":"balanced"}`, sid, csrf)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result["ok"] != true || strings.Contains(w.Body.String(), "test-USB") {
		t.Fatal(w.Code, w.Body)
	}
	token := result["viewer_token"].(string)
	server := httptest.NewServer(s)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	receive := func(c *websocket.Conn, kind string) M {
		t.Helper()
		var m M
		if err := wsjson.Read(ctx, c, &m); err != nil || m["type"] != kind {
			t.Fatal(kind, err, m)
		}
		return m
	}
	dial := func(suffix, cookie string) (*websocket.Conn, M) {
		t.Helper()
		c, _, e := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws/devices/"+pub+suffix, &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {"wsid=" + cookie}, "Origin": {server.URL}}})
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { c.CloseNow() })
		hello := receive(c, "hello")
		if hello["device_id"] != pub {
			t.Fatal(hello)
		}
		return c, hello
	}
	events, _, e := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws/events", &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {"wsid=" + admin}, "Origin": {server.URL}}})
	if e != nil {
		t.Fatal(e)
	}
	defer events.CloseNow()
	receive(events, "hello")
	// Only actual video connections count. Control changes share the event socket.
	checkViewers := func(want int) {
		t.Helper()
		for {
			var m M
			if err := wsjson.Read(ctx, events, &m); err != nil {
				t.Fatal(err)
			}
			if m["type"] != "viewer_count" {
				continue
			}
			if len(m) != 3 || m["device_id"] != pub || m["viewer_count"] != float64(want) {
				t.Fatal("unexpected viewer count or private fields", m)
			}
			return
		}
	}
	video, hello := dial("/video?rtc=1&viewer_token="+token, sid)
	checkViewers(1)
	// Closing the previous socket first must not turn its later cleanup into a failure or stop this viewer.
	for _, tc := range []struct {
		body string
		code int
	}{
		{`{}`, 400}, {`{"viewer_token":"retired"}`, 200},
	} {
		w = call(s, "POST", prefix+"/mirror/stop-self", tc.body, sid, csrf)
		if w.Code != tc.code || tc.code == 200 && !strings.Contains(w.Body.String(), `"stopped":false`) {
			t.Fatal(w.Code, w.Body)
		}
	}
	if hello["video_transport"] != "raw-v2" || hello["rtc"] == true || hello["video_upstream"] != "adb-direct" || hello["rtc_fallback_reason"] != "disabled" {
		t.Fatal(hello)
	}
	typ, wire, e := video.Read(ctx)
	if e != nil || typ != websocket.MessageBinary || !strings.HasPrefix(string(wire), "SGV2") {
		t.Fatal(typ, e, wire)
	}
	wsjson.Write(ctx, video, M{"type": "video_ping", "token": 2})
	if receive(video, "video_pong")["token"] != float64(2) {
		t.Fatal("ping")
	}
	wsjson.Write(ctx, video, M{"type": "video_cadence", "token": 3, "windowMs": 3000})
	if receive(video, "video_cadence")["sample"].(M)["gatewayFrames"] != float64(1) {
		t.Fatal("cadence")
	}
	probe := receive(video, "rate_probe")
	if token, ok := probe["token"].(string); !ok || token == "" {
		t.Fatal(probe)
	}
	wsjson.Write(ctx, video, M{"type": "rate_ack", "token": probe["token"]})
	ctrl, controlHello := dial("/control", sid)
	if controlHello["control_ack"] != true {
		t.Fatal("missing control sampling support")
	}
	wsjson.Write(ctx, ctrl, M{"type": "bind_viewer", "id": hello["client_id"]})
	wsjson.Write(ctx, ctrl, M{"type": "acquire_control"})
	if receive(ctrl, "control_lock")["ok"] != true {
		t.Fatal("lease")
	}
	other, otherHello := dial("/control", admin)
	wsjson.Write(ctx, other, M{"type": "acquire_control"})
	if receive(other, "control_lock")["ok"] != false {
		t.Fatal("lease stolen")
	}
	other.Write(ctx, websocket.MessageBinary, []byte{6})
	if receive(other, "control_lock")["ok"] != false {
		t.Fatal("foreign input")
	}
	ctrl.Write(ctx, websocket.MessageBinary, []byte{125, 0, 1, 2, 3})
	receive(ctrl, "error")
	ctrl.Write(ctx, websocket.MessageBinary, []byte{5})
	// Read the exact messages sent to Android, including synthetic releases.
	next := func() []byte {
		t.Helper()
		select {
		case packet := <-out:
			return packet
		case <-time.After(time.Second):
			t.Fatal("missing control packet")
			return nil
		}
	}
	if packet := next(); !bytes.Equal(packet, []byte{5}) {
		t.Fatal(packet)
	}
	wsjson.Write(ctx, other, M{"type": "control_base64", "data": "Bg==", "token": 4})
	if receive(other, "control_lock")["ok"] != false {
		t.Fatal("unowned command acknowledged")
	}
	wsjson.Write(ctx, ctrl, M{"type": "control_base64", "data": "Bg==", "token": 5})
	if !bytes.Equal(next(), []byte{6}) || receive(ctrl, "control_ack")["token"] != float64(5) {
		t.Fatal("missing sampled input receipt")
	}
	// The high half of the pointer ID must survive a change of controller.
	touch := func(action, finger, x byte) []byte {
		b := make([]byte, 32)
		b[0], b[1], b[3], b[13], b[17], b[18], b[20] = 2, action, finger, x, 42, 5, 3
		if action != 1 {
			b[22], b[23] = 255, 255
		}
		return b
	}
	// Confirm that each accepted event traverses the WebSocket and control socket.
	inject := func(c *websocket.Conn, b []byte) {
		t.Helper()
		if err := c.Write(ctx, websocket.MessageBinary, b); err != nil {
			t.Fatal(err)
		}
		if got := next(); !bytes.Equal(got, b) {
			t.Fatalf("got %x, want %x", got, b)
		}
	}
	if w = call(s, "GET", "/api/workbench/snapshot", "", sid, ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"viewer_count":1`) || strings.Contains(w.Body.String(), token) || strings.Contains(w.Body.String(), "test-USB") {
		t.Fatal(w.Code, w.Body)
	}
	inject(ctrl, touch(0, 1, 50))
	// A rejected duplicate down must not revoke the lease or replay the tap.
	if err := ctrl.Write(ctx, websocket.MessageBinary, touch(0, 1, 50)); err != nil {
		t.Fatal(err)
	}
	receive(ctrl, "input_error")
	wsjson.Write(ctx, ctrl, M{"type": "control_keepalive"})
	if receive(ctrl, "control_lock")["ok"] != true {
		t.Fatal("input failure revoked control")
	}
	inject(ctrl, touch(0, 2, 80))
	inject(ctrl, touch(0, 3, 110))
	// Lifting the middle finger must leave both other drags active and allow its ID to be reused.
	inject(ctrl, touch(2, 2, 85))
	inject(ctrl, touch(1, 2, 85))
	inject(ctrl, touch(2, 3, 120))
	inject(ctrl, touch(2, 1, 60))
	inject(ctrl, touch(0, 2, 90))
	wsjson.Write(ctx, other, M{"type": "takeover_control"})
	if receive(other, "control_lock")["ok"] != true {
		t.Fatal("takeover failed")
	}
	if receive(ctrl, "control_released")["reason"] != "takeover" {
		t.Fatal("old controller was not notified")
	}
	releases := map[byte][]byte{1: touch(1, 1, 60), 2: touch(1, 2, 90), 3: touch(1, 3, 120)}
	for len(releases) > 0 {
		got := next()
		if len(got) != 32 || !bytes.Equal(got, releases[got[3]]) {
			t.Fatalf("unexpected takeover release %x", got)
		}
		delete(releases, got[3])
	}
	ctrl.Write(ctx, websocket.MessageBinary, []byte{6})
	if receive(ctrl, "control_lock")["ok"] != false {
		t.Fatal("stale lease")
	}
	inject(other, touch(0, 1, 73))
	other.CloseNow()
	if got := next(); !bytes.Equal(got, touch(1, 1, 73)) {
		t.Fatalf("disconnect release %x", got)
	}
	w = call(s, "POST", "/api/admin/devices/"+pub+"/control/transfer", `{"target_client_id":"`+hello["client_id"].(string)+`"}`, admin, key)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	wsjson.Write(ctx, ctrl, M{"type": "control_keepalive"})
	if receive(ctrl, "control_lock")["ok"] != true {
		t.Fatal("transfer did not target active websocket")
	}
	// A delayed release from a different administrator tab must not cancel the transfer.
	stale, _ := dial("/control", admin)
	wsjson.Write(ctx, stale, M{"type": "release_control"})
	if receive(stale, "control_released")["ok"] != false {
		t.Fatal("a different control connection removed the active lease")
	}
	stale.CloseNow()
	inject(ctrl, touch(0, 1, 21))
	s.release(id, "admin", otherHello["client_id"].(string), false)
	inject(ctrl, touch(2, 1, 22))
	inject(ctrl, touch(0, 2, 23))
	inject(ctrl, touch(1, 2, 23))
	wsjson.Write(ctx, ctrl, M{"type": "control_keepalive"})
	if receive(ctrl, "control_lock")["ok"] != true {
		t.Fatal("stale disconnect affected the current owner")
	}
	if _, e = db.Exec("UPDATE control_locks SET expires_at=0 WHERE device_id=?", id); e != nil {
		t.Fatal(e)
	}
	s.mirrors.Expire(time.Now())
	if got := next(); !bytes.Equal(got, touch(1, 1, 22)) {
		t.Fatalf("expired lease release %x", got)
	}
	wsjson.Write(ctx, ctrl, M{"type": "acquire_control"})
	if receive(ctrl, "control_lock")["ok"] != true {
		t.Fatal("reacquire failed")
	}
	// An old drag must not recreate a released pointer, even after reacquiring.
	ctrl.Write(ctx, websocket.MessageBinary, touch(2, 1, 22))
	ctrl.Write(ctx, websocket.MessageBinary, touch(1, 1, 22))
	for finger := byte(1); finger <= 10; finger++ {
		inject(ctrl, touch(0, finger, 60))
	}
	ctrl.Write(ctx, websocket.MessageBinary, touch(0, 11, 60))
	receive(ctrl, "input_error")
	for finger := byte(1); finger <= 10; finger++ {
		inject(ctrl, touch(1, finger, 60))
	}
	inject(ctrl, touch(0, 1, 24))
	grant("false")
	if got := next(); !bytes.Equal(got, touch(1, 1, 24)) {
		t.Fatalf("revocation release %x", got)
	}
	for _, c := range []*websocket.Conn{video, ctrl} {
		if _, _, e = c.Read(ctx); websocket.CloseStatus(e) != 4403 {
			t.Fatal("access not revoked", e)
		}
	}
	checkViewers(0)
	var n int
	if e = db.QueryRow("SELECT count(*) FROM control_locks").Scan(&n); e != nil || n != 0 {
		t.Fatal(n, e)
	}
	if w = call(s, "POST", prefix+"/mirror/idle-stop", "{}", admin, key); w.Code != 200 || !strings.Contains(w.Body.String(), `"stopped":true`) {
		t.Fatal(w.Code, w.Body)
	}
}
