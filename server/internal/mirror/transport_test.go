package mirror

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestTransport uses a real pair of TCP channels and a fake ADB launcher. Nothing accesses an Android host.
func TestTransport(t *testing.T) {
	listener, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer listener.Close()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	var removed, stopped atomic.Bool
	var launcher atomic.Value
	adb := device.ADB{Run: func(ctx context.Context, args ...string) (string, error) {
		cmd := strings.Join(args, " ")
		switch {
		case strings.Contains(cmd, "forward tcp:0"):
			return port, nil
		case strings.Contains(cmd, "forward --remove"):
			removed.Store(true)
		case strings.Contains(cmd, "app_process"):
			launcher.Store(cmd)
			<-ctx.Done()
			stopped.Store(true)
		}
		return "", nil
	}}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	received := make(chan byte, 1)
	go func() {
		video, e := listener.Accept()
		if e != nil {
			return
		}
		defer video.Close()
		video.Write([]byte{0})
		control, e := listener.Accept()
		if e != nil {
			return
		}
		defer control.Close()
		video.Write(streamFixture("5.1", "raw"))
		var b [1]byte
		if _, e = io.ReadFull(control, b[:]); e == nil {
			received <- b[0]
		}
	}()
	t.Setenv("SCRCPY_SERVER_VERSION", "5.1")
	t.Setenv("SG_RTC_TARGET", "emulator-5554")
	c, e := config.Load()
	if e != nil {
		t.Fatal(e)
	}
	opts := Options{Profile: "balanced", Bitrate: 3000000, Size: 1280, FPS: 30, Mode: "raw"}
	src, e := Open(ctx, c, ".", adb, device.Device{Address: "emulator-5554"}, nil, opts, &rtc.Hub{})
	if e != nil {
		t.Fatal(e)
	}
	defer src.Close()
	if src.Fallback != "upstream_prepare" || src.RTC != nil {
		t.Fatal("failed RTC setup did not fall back")
	}
	if e = src.Send([]byte{5}); e != nil {
		t.Fatal(e)
	}
	select {
	case msg := <-received:
		if msg != 5 {
			t.Fatal(msg)
		}
	case <-ctx.Done():
		t.Fatal("control write timeout")
	}
	var n int
	ReadStream(src.Video, src.Version, src.Options.Mode, func(p Frame) { n++ })
	src.Close()
	if n != 2 || !stopped.Load() || !removed.Load() {
		t.Fatal(n, stopped.Load(), removed.Load())
	}
	cmd := launcher.Load().(string)
	for _, arg := range []string{"Server 5.1", "video_codec=h264", "send_frame_meta=true", "send_stream_meta=false", "max_size=1280", "scid="} {
		if !strings.Contains(cmd, arg) {
			t.Fatal(cmd)
		}
	}
}
