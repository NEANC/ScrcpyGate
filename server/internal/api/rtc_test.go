package api

import (
	"context"
	"net"
	"testing"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
)

// TestRTCRestart keeps the viewer on WS after fallback until a new capture is running.
func TestRTCRestart(t *testing.T) {
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	var stream *rtc.Stream
	manager := mirror.NewManager(cfg, func(ctx context.Context, d device.Device, o mirror.Options) (*mirror.Source, error) {
		in, out := net.Pipe()
		src := &mirror.Source{Video: in, Close: func() { in.Close(); out.Close() }, Version: "5.1", Options: o, RTC: stream}
		if stream == nil {
			src.Fallback = "upstream_video"
		}
		return src, nil
	})
	defer manager.Close()
	d := device.Device{ID: "d", Address: "usb", Enabled: true}
	o := mirror.Options{Mode: "raw", FPS: 30}
	token, err := manager.Start(d, o, "viewer")
	if err != nil {
		t.Fatal(err)
	}
	s := manager.Session("d")
	v, err := s.Join("viewer", token, false)
	if err != nil {
		t.Fatal(err)
	}
	var p peer
	hello := M{}
	p.bind(s, true, hello)
	if hello["rtc_fallback_reason"] != "upstream_video" {
		t.Fatal(hello)
	}
	var sent []M
	send := func(m M) error { sent = append(sent, m); return nil }
	update := func(want int) {
		t.Helper()
		if err := p.update(s, v, send); err != nil || len(sent) != want {
			t.Fatal(err, sent)
		}
	}
	restart := func(next *rtc.Stream) {
		t.Helper()
		stream = next
		if result := s.Restart(d, o); result["restarted"] != true {
			t.Fatal(result)
		}
	}
	update(0)
	restart(&rtc.Stream{})
	update(1)
	if sent[0]["type"] != "rtc_ready" || sent[0]["rtc"] != true {
		t.Fatal(sent)
	}
	p.release(s, v)
	update(1)
	restart(&rtc.Stream{})
	update(2)
	restart(nil)
	update(4)
	if sent[2]["type"] != "rtc_fallback" || sent[2]["rtc_epoch"] != sent[1]["rtc_epoch"] || sent[3]["type"] != "rtc_upstream_fallback" || sent[3]["rtc_fallback_reason"] != "upstream_video" {
		t.Fatal(sent)
	}
	update(4)
}
