package api

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// TestLiveVideoSources uses a disposable Gate DB. Direct mode needs a mounted
// directory. The independent scrcpy test needs an explicitly selected ADB target
// and launches the normal temporary scrcpy server. Neither test sends input.
func TestLiveVideoSources(t *testing.T) {
	for _, source := range []string{"framebus", "scrcpy"} {
		t.Run(source, func(t *testing.T) {
			t.Setenv("SCRCPY_CODEC_PROBE", "false")
			t.Setenv("SG_RTC_ENABLED", "false")
			t.Setenv("FRAMEBUS_DEVICES", "{}")
			serial := os.Getenv("SCRCPY_TEST_SERIAL")
			direct := source == "framebus"
			if direct {
				dir := os.Getenv("FRAMEBUS_TEST_DIR")
				if dir == "" {
					t.Skip("set FRAMEBUS_TEST_DIR to enable direct streaming")
				}
				serial = "fixture:5555"
				mapping, _ := json.Marshal(M{serial: dir})
				t.Setenv("FRAMEBUS_DEVICES", string(mapping))
				t.Setenv("FRAMEBUS_VIDEO_DEVICES", "[\"fixture:5555\"]")
			} else if serial == "" {
				t.Skip("set SCRCPY_TEST_SERIAL to enable scrcpy")
			}
			s, db := fixture(t)
			if direct {
				s.devices.ADB.Run = func(context.Context, ...string) (string, error) {
					t.Error("direct mode started ADB")
					return "", os.ErrPermission
				}
			}
			sid, key := adminSession(t, s)
			if _, err := db.Exec("INSERT INTO devices(id,name,address,enabled,created_at) VALUES('video','Live',?,1,'now')", serial); err != nil {
				t.Fatal(err)
			}
			id := db.PublicID("video")
			prefix := "/api/devices/" + id + "/mirror/"
			w := call(s, "POST", prefix+"start?compact=1", "{}", sid, key)
			var start M
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &start) != nil || start["ok"] != true {
				t.Fatal("video start failed", w.Code)
			}
			defer s.mirrors.Session("video").Stop()
			server := httptest.NewServer(s)
			defer server.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
			defer cancel()
			ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws/devices/"+id+"/video?rtc=1&viewer_token="+start["viewer_token"].(string),
				&websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {"wsid=" + sid}, "Origin": {server.URL}}})
			if err != nil {
				t.Fatal(err)
			}
			defer ws.CloseNow()
			ws.SetReadLimit(24 << 20)
			var hello M
			if err := wsjson.Read(ctx, ws, &hello); err != nil || hello["type"] != "hello" || hello["video_transport"] != "raw-v2" || hello["rtc"] == true {
				t.Fatal("invalid handshake", err)
			}
			if (hello["video_upstream"] == "framebus") != direct || hello["session"].(M)["video_source"] != source {
				t.Fatal("wrong video source")
			}
			if direct && (hello["control_upstream"] != "framebus" || hello["rtc_fallback_reason"] != nil) {
				t.Fatal("wrong direct controls")
			}
			for i := 0; i < 4; {
				kind, p, err := ws.Read(ctx)
				if err != nil {
					t.Fatal(err)
				}
				if kind != websocket.MessageBinary {
					continue
				}
				if len(p) < 37 || string(p[:4]) != "SGV2" || int(binary.BigEndian.Uint32(p[28:])) != len(p)-32 || i == 0 && p[5]&3 != 3 {
					t.Fatal("invalid video packet")
				}
				if i == 0 {
					t.Logf("%s %dx%d, IDR %d bytes", hello["video_upstream"], binary.BigEndian.Uint16(p[24:]), binary.BigEndian.Uint16(p[26:]), len(p)-32)
				}
				i++
			}
			if direct {
				body, _ := json.Marshal(M{"client_id": hello["client_id"]})
				w = call(s, "POST", prefix+"frame", string(body), sid, key)
				pic, err := png.DecodeConfig(w.Body)
				if err != nil || pic.Width != 1280 || pic.Height != 720 {
					t.Fatal("capture during video", err, pic)
				}
			}
		})
	}
}
