package api

import (
	"context"
	"encoding/json"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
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
	t.Setenv("SCRCPY_SERVER_VERSION", "3.1")
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	if _, e := db.Exec("INSERT OR REPLACE INTO settings(key,value) VALUES('video_bandwidth_profile','h264:auto')"); e != nil {
		t.Fatal(e)
	}
	sid, csrf := addViewer(t, s)
	l, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	_, port, _ := net.SplitHostPort(l.Addr().String())
	s.devices.ADB.Run = func(ctx context.Context, args ...string) (string, error) {
		cmd := strings.Join(args, " ")
		switch {
		case strings.Contains(cmd, "forward tcp:0"):
			return port, nil
		case strings.Contains(cmd, "app_process"):
			<-ctx.Done()
		}
		return "device", nil
	}
	out := make(chan byte, 4)
	go func() {
		v, e := l.Accept()
		if e != nil {
			return
		}
		defer v.Close()
		v.Write([]byte{0})
		c, e := l.Accept()
		if e != nil {
			return
		}
		defer c.Close()
		v.Write([]byte{128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 1, 0x67, 0x11, 0, 0, 1, 0x68, 0x22})
		v.Write([]byte{64, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 5, 0, 0, 1, 0x65, 0x80})
		var b [1]byte
		for {
			if _, e = c.Read(b[:]); e != nil {
				return
			}
			out <- b[0]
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
	video, hello := dial("/video?rtc=1&viewer_token="+token, sid)
	if hello["video_transport"] != "raw-v2" || hello["rtc"] == true {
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
	ctrl, _ := dial("/control", sid)
	wsjson.Write(ctx, ctrl, M{"type": "bind_viewer", "id": hello["client_id"]})
	wsjson.Write(ctx, ctrl, M{"type": "acquire_control"})
	if receive(ctrl, "control_lock")["ok"] != true {
		t.Fatal("lease")
	}
	other, _ := dial("/control", admin)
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
	select {
	case v := <-out:
		if v != 5 {
			t.Fatal(v)
		}
	case <-ctx.Done():
		t.Fatal("control timeout")
	}
	if w = call(s, "GET", "/api/workbench/snapshot", "", sid, ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"viewer_count":1`) || strings.Contains(w.Body.String(), token) || strings.Contains(w.Body.String(), "test-USB") {
		t.Fatal(w.Code, w.Body)
	}
	wsjson.Write(ctx, other, M{"type": "takeover_control"})
	if receive(other, "control_lock")["ok"] != true {
		t.Fatal("takeover failed")
	}
	ctrl.Write(ctx, websocket.MessageBinary, []byte{6})
	if receive(ctrl, "control_lock")["ok"] != false {
		t.Fatal("stale lease")
	}
	w = call(s, "POST", "/api/admin/devices/"+pub+"/control/transfer", `{"target_client_id":"`+hello["client_id"].(string)+`"}`, admin, key)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	wsjson.Write(ctx, ctrl, M{"type": "control_keepalive"})
	if receive(ctrl, "control_lock")["ok"] != true {
		t.Fatal("transfer did not target active websocket")
	}
	grant("false")
	for _, c := range []*websocket.Conn{video, ctrl} {
		if _, _, e = c.Read(ctx); websocket.CloseStatus(e) != 4403 {
			t.Fatal("access not revoked", e)
		}
	}
	var n int
	if e = db.QueryRow("SELECT count(*) FROM control_locks").Scan(&n); e != nil || n != 0 {
		t.Fatal(n, e)
	}
	if w = call(s, "POST", prefix+"/mirror/idle-stop", "{}", admin, key); w.Code != 200 || !strings.Contains(w.Body.String(), `"stopped":true`) {
		t.Fatal(w.Code, w.Body)
	}
}
