package api

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/notification"
	"strings"
	"sync/atomic"
	"testing"
)

// TestDevicesAndGrants exercises partial edits, opaque identifiers, permissions and one queued outage.
func TestDevicesAndGrants(t *testing.T) {
	s, db := fixture(t)
	t.Setenv("SCRCPY_CODEC_PROBE", "false")
	admin, key := adminSession(t, s)
	viewer, csrf := addViewer(t, s)
	var down atomic.Bool
	s.devices.ADB.Run = func(ctx context.Context, args ...string) (string, error) {
		if down.Load() {
			return "offline", nil
		}
		return "device", nil
	}
	if e := db.Provision(); e != nil {
		t.Fatal(e)
	}
	if _, e := db.Exec("UPDATE users SET qq='120011' WHERE username='viewer'"); e != nil {
		t.Fatal(e)
	}
	q := notification.Queue{DB: db, Root: s.root}
	if e := q.Save(notification.Config{Enabled: true, URL: "https://localhost", Events: []string{"device_offline"}}); e != nil {
		t.Fatal(e)
	}
	const devices = "/api/admin/devices"
	const perms = "/api/admin/permissions"
	if w := call(s, "PUT", devices, `{"address":"bad.test"}`, admin, key); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := call(s, "PUT", devices, `{"address":"usb-secret"}`, viewer, csrf); w.Code != 403 {
		t.Fatal(w.Code)
	}
	w := call(s, "PUT", devices, `{"address":"usb-secret","name":"usb-secret"}`, admin, key)
	var resp struct {
		ID string `json:"device_id"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &resp) != nil || !strings.HasPrefix(resp.ID, "device_") {
		t.Fatal(w.Code, w.Body)
	}
	if w := call(s, "PUT", devices, `{"address":"usb-secret","name":"duplicate"}`, admin, key); w.Code != 409 {
		t.Fatalf("duplicate address status %d: %s", w.Code, w.Body)
	}
	public := db.PublicID(resp.ID)
	if w := call(s, "GET", devices, "", admin, ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"video_encoders":null`) {
		t.Fatal("missing unknown encoder state for administrator", w.Code)
	}
	read := func(visible bool) {
		t.Helper()
		w := call(s, "GET", "/api/devices", "", viewer, "")
		if w.Code != 200 || strings.Contains(w.Body.String(), "video_encoders") || strings.Contains(w.Body.String(), "usb-secret") || strings.Contains(w.Body.String(), resp.ID) || strings.Contains(w.Body.String(), public) != visible {
			t.Fatal(w.Code, w.Body)
		}
	}
	read(false)
	grant := fmt.Sprintf(`{"device_id":%q,"username":"viewer","can_control":false}`, public)
	if w := call(s, "PUT", perms, grant, admin, key); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	read(true)
	if w := call(s, "GET", "/api/devices/"+public+"/metrics", "", viewer, ""); w.Code != 403 {
		t.Fatal(w.Code)
	}
	checkWorkbench := func(visible bool) {
		t.Helper()
		for _, path := range []string{"/api/devices", "/api/workbench/snapshot"} {
			w := call(s, "GET", path, "", admin, "")
			var data struct {
				Devices []struct{ ID string } `json:"devices"`
			}
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &data) != nil {
				t.Fatal(path, w.Code)
			}
			found := false
			for _, d := range data.Devices {
				found = found || d.ID == public
			}
			if found != visible {
				t.Fatalf("%s: device visible = %v, want %v", path, found, visible)
			}
		}
	}
	down.Store(true)
	for range 2 {
		if w := call(s, "POST", devices+"/"+resp.ID+"/adb/reconnect", "", admin, key); w.Code != 200 || !strings.Contains(w.Body.String(), "offline") {
			t.Fatal(w.Code, w.Body)
		}
	}
	checkWorkbench(true) // Offline devices remain available for reconnection.
	var alerts int
	if e := db.QueryRow("SELECT count(*) FROM push_deliveries WHERE username='viewer' AND event='device_offline'").Scan(&alerts); e != nil || alerts != 1 {
		t.Fatal("queue", alerts, e)
	}
	if w := call(s, "PUT", devices, fmt.Sprintf(`{"device_id":%q,"enabled":false}`, resp.ID), admin, key); w.Code != 200 || !strings.Contains(w.Body.String(), "usb-secret") {
		t.Fatal(w.Code, w.Body)
	}
	read(false)
	checkWorkbench(false)
	if w := call(s, "GET", devices, "", admin, ""); w.Code != 200 || !strings.Contains(w.Body.String(), resp.ID) {
		t.Fatal("missing disabled device in management inventory", w.Code)
	}
	if w := call(s, "DELETE", devices+"/"+resp.ID, "", admin, key); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	if w := call(s, "GET", "/api/admin/adb/status", "", admin, key); w.Code != 200 || strings.Contains(w.Body.String(), resp.ID) {
		t.Fatal(w.Code, w.Body)
	}
}

// TestDeviceMetricsAreDisabled keeps the route compatible without sampling Android hardware.
func TestDeviceMetricsAreDisabled(t *testing.T) {
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	if _, e := db.Exec("INSERT INTO devices(id,name,address,created_at) VALUES ('metrics-device','Metrics','USB1','now')"); e != nil {
		t.Fatal(e)
	}
	s.devices.ADB.Run = func(context.Context, ...string) (string, error) {
		t.Fatal("metrics endpoint invoked ADB")
		return "", nil
	}
	w := call(s, "GET", "/api/devices/metrics-device/metrics", "", admin, key)
	var response map[string]any
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &response) != nil || response["status"] != "unavailable" || response["reason"] != "device_metrics_removed" {
		t.Fatal(w.Code, w.Body)
	}
}
