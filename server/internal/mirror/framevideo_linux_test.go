package mirror

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
)

func mappedVideo(t *testing.T, dir string) (*Manager, device.Device) {
	t.Helper()
	t.Setenv("FRAMEBUS_DEVICES", fmt.Sprintf(`{"screen-a:5555":%q}`, dir))
	t.Setenv("FRAMEBUS_VIDEO_DEVICES", `["screen-a:5555"]`)
	c := new(config.Config)
	adb := device.ADB{Run: func(context.Context, ...string) (string, error) {
		t.Error("mapped video attempted to launch ADB")
		return "", unavailable
	}}
	m := NewManager(c, func(ctx context.Context, d device.Device, o Options) (*Source, error) {
		return Open(ctx, c, ".", adb, d, device.Status{}, o, &rtc.Hub{})
	})
	t.Cleanup(m.Close)
	return m, device.Device{ID: "test", Address: "screen-a:5555", Enabled: true}
}

func TestFrameVideoMissingSocketDoesNotLaunchADB(t *testing.T) {
	m, d := mappedVideo(t, t.TempDir())
	if token, err := m.Start(d, Options{Mode: "raw"}, "test"); err == nil || token != "" {
		t.Fatal("no socket, got reservation", token)
	}
}

// Opt-in integration test for the deployed video service. Run under Gate's
// normal UID. Only the video socket is opened, with no device input.
func TestLiveFrameVideo(t *testing.T) {
	dir := os.Getenv("FRAMEBUS_TEST_DIR")
	if dir == "" {
		t.Skip("set FRAMEBUS_TEST_DIR to the mapped directory containing video.sock")
	}
	m, d := mappedVideo(t, dir)
	token, err := m.Start(d, Options{FrameBus: true, Mode: "raw", Size: 1280, FPS: 30, Bitrate: 4_000_000}, "test")
	if err != nil {
		t.Fatal(err)
	}
	s := m.Session(d.ID)
	v, err := s.Join("test", token, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Leave(v)
	var seq uint32
	for i := range 4 {
		if i == 3 {
			s.Prime(v)
		}
		select {
		case p := <-v.Frames:
			v.Consumed(p)
			if len(p) < 37 || string(p[:4]) != "SGV2" || p[4] != 1 || p[7] != 32 || int(be.Uint32(p[28:])) != len(p)-32 || be.Uint32(p[8:]) <= seq {
				t.Fatal("invalid or replayed SGV2 frame")
			}
			seq = be.Uint32(p[8:])
			w, h := be.Uint16(p[24:]), be.Uint16(p[26:])
			if w == 0 || h == 0 || (i == 0 || i == 3) && p[5]&3 != 3 {
				t.Fatalf("bad dimensions or missing IDR config at %d", seq)
			}
			t.Logf("frame %d: %dx%d, flags=%d, bytes=%d", seq, w, h, p[5], len(p)-32)
		case <-v.Done:
			t.Fatal("direct capture disconnected")
		case <-time.After(6 * time.Second):
			t.Fatal("timeout waiting for frame", i)
		}
	}
	if snap := s.Snapshot("public"); snap["video_source"] != "framebus" || snap["stream_health"] != "healthy" {
		t.Fatal(snap)
	}
}
