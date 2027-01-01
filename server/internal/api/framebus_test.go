package api

import (
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"runtime"
	"strings"
	"testing"
)

func TestFrameBusRequiresViewGrantAndSession(t *testing.T) {
	s, db := fixture(t)
	admin, csrf := adminSession(t, s)
	viewer, key := addViewer(t, s)
	if _, err := db.Exec("INSERT INTO devices(id,name,address,enabled,created_at) VALUES('internal','A','screen-a:5555',1,'now')"); err != nil {
		t.Fatal(err)
	}
	id := db.PublicID("internal")
	path := "/api/devices/" + id + "/mirror/frame"
	for _, user := range []struct {
		sid, key string
		want     int
	}{{viewer, key, 403}, {admin, csrf, 409}} {
		w := call(s, "POST", path, `{"client_id":"not-live"}`, user.sid, user.key)
		if w.Code != user.want || strings.Contains(w.Body.String(), "screen-a") {
			t.Fatal(w.Code, w.Body)
		}
	}
	if _, err := db.Exec("INSERT INTO user_devices(username,device_id,can_view,can_control) VALUES('viewer','internal',1,0)"); err != nil {
		t.Fatal(err)
	}
	w := call(s, "POST", path, `{"preview":true}`, viewer, key)
	if w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
	w = call(s, "POST", path, `{"preview":true}`, admin, csrf)
	if w.Code != 503 {
		t.Fatal(w.Code, w.Body)
	}
}

func TestFrameBusModeScope(t *testing.T) {
	t.Setenv("FRAMEBUS_DEVICES", "{\"screen-a:5555\":\"/run/framebus/screen-a\"}")
	t.Setenv("FRAMEBUS_VIDEO_DEVICES", "[\"screen-a:5555\"]")
	s, db := fixture(t)
	sid, csrf := adminSession(t, s)
	if _, err := db.Exec("INSERT INTO devices(id,name,address,enabled,created_at) VALUES('fb','A','screen-a:5555',1,'now'),('old','B','screen-b:5555',1,'now')"); err != nil {
		t.Fatal(err)
	}
	request := func(id string, value M, status int) M {
		t.Helper()
		path := "/api/admin/video/runtime?area=quality&device_id=" + id
		w := call(s, "GET", path, "", sid, csrf)
		var data M
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &data) != nil {
			t.Fatal(w.Code, w.Body)
		}
		if strings.Contains(w.Body.String(), "/run/framebus") {
			t.Fatal("private directory exposed")
		}
		if value != nil {
			b, _ := json.Marshal(M{"revision": data["revision"], "values": value})
			w = call(s, "PUT", path, string(b), sid, csrf)
			if w.Code != status {
				t.Fatal(w.Code, w.Body)
			}
		}
		return data
	}
	for _, id := range []string{"old", ""} {
		request(id, M{"framebus_video": true}, 422)
	}
	if runtime.GOOS != "linux" {
		request("fb", M{"framebus_video": true}, 422)
		return
	}
	d, _ := s.devices.Get("fb")
	opts := mirror.Options{Size: 1920, FPS: 60, Mode: "legacy", Auto: true, Adaptive: true, Bitrate: 10000000}
	check := func(direct bool) {
		t.Helper()
		got := s.captureOptions(d, opts)
		if direct && (!got.FrameBus || got.Mode != "raw" || got.FPS != 30 || got.Size != 1280 || got.Auto || got.Adaptive) || !direct && got != opts {
			t.Fatal(got)
		}
		w := call(s, "GET", "/api/devices", "", sid, "")
		if w.Code != 200 || strings.Contains(w.Body.String(), "/run/framebus") || strings.Contains(w.Body.String(), "\"video_source\":\"framebus\"") != direct {
			t.Fatal(w.Code, w.Body)
		}
	}
	check(true)
	request("fb", M{"framebus_video": "false"}, 422)
	request("fb", M{"framebus_video": false}, 200)
	check(false)
	request("fb", M{}, 200)
	check(true)
}
