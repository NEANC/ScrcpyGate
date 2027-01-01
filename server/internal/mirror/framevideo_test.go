package mirror

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"testing"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
)

func TestFrameVideoSessionPublishesRawV2AndRequestsIDR(t *testing.T) {
	local, peer := net.Pipe()
	defer peer.Close()
	peer.SetDeadline(time.Now().Add(4 * time.Second))
	handshake := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(peer).ReadString('\n')
		handshake <- line
		// Session, codec config and a single IDR at 123 us, all big endian.
		peer.Write([]byte{
			128, 0, 0, 0, 0, 0, 5, 0, 0, 0, 2, 208,
			64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 1, 0x67, 0x11, 0, 0, 1, 0x68, 0x22,
			32, 0, 0, 0, 0, 0, 0, 123, 0, 0, 0, 5, 0, 0, 1, 0x65, 0x80,
		})
	}()
	m := NewManager(new(config.Config), func(ctx context.Context, _ device.Device, o Options) (*Source, error) {
		return startFrameVideo(ctx, local, "/missing", o)
	})
	defer m.Close()
	d := device.Device{ID: "a", Address: "screen-a:5555", Enabled: true}
	token, err := m.Start(d, Options{Mode: "legacy", FPS: 60, Auto: true, Adaptive: true, FrameBus: true}, "a")
	if err != nil {
		t.Fatal(err)
	}
	if line := <-handshake; line != "FBV1 1280 30 4000000\n" {
		t.Fatalf("request %q", line)
	}
	s := m.Session(d.ID)
	v, err := s.Join("a", token, false)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case frame := <-v.Frames:
		if len(frame) != 47 || string(frame[:4]) != "SGV2" || frame[5] != 7 || be.Uint16(frame[24:]) != 1280 || be.Uint16(frame[26:]) != 720 || frame[45] != 0x65 {
			t.Fatalf("frame %x", frame)
		}
	case <-time.After(time.Second):
		t.Fatal("no key frame")
	}
	if bridge, _, reason := s.Bridge(); bridge != nil || reason != "framebus" {
		t.Fatal("unexpected RTC transport", reason)
	}
	snap := s.Snapshot("a")
	if snap["stream_mode"] != "raw" {
		t.Fatalf("direct stream advertised %v", snap["stream_mode"])
	}
	opts := snap["video"].(Options)
	if opts.Auto || opts.Adaptive || opts.FPS != 30 || opts.Mode != "raw" {
		t.Fatal(opts)
	}
	for _, p := range [][]byte{{5}, keyInput(0, 3), touchInput(0, 7, 10, 20), {1, 0, 0, 0, 1, 'x'}} {
		if err := s.Send(p, func() bool { return true }); !errors.Is(err, unavailable) {
			t.Fatalf("unexpected fallback %x: %v", p, err)
		}
	}
	s.Prime(v)
	var b [1]byte
	if _, err = io.ReadFull(peer, b[:]); err != nil || b[0] != 'K' {
		t.Fatalf("expected K, got %x (%v)", b, err)
	}
	s.Stop()
	if _, err = peer.Read(b[:]); err != io.EOF {
		t.Fatal("video socket not closed", err)
	}
}

func TestFrameVideoRejectsInvalidSessionHeaderAndCloses(t *testing.T) {
	for _, header := range [][]byte{make([]byte, 12), {128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1}, {128, 0, 0, 0, 0, 0, 0, 1, 0, 0, 32, 1}} {
		local, peer := net.Pipe()
		defer peer.Close()
		peer.SetDeadline(time.Now().Add(2 * time.Second))
		handshake := make(chan string, 1)
		go func() {
			line, _ := bufio.NewReader(peer).ReadString('\n')
			handshake <- line
			peer.Write(header)
		}()
		src, err := startFrameVideo(t.Context(), local, "/missing", Options{Size: 960, FPS: 24, Bitrate: 1650000})
		if src != nil || !errors.Is(err, invalidStream) {
			t.Fatalf("accepted header %x, %v", header, err)
		}
		if line := <-handshake; line != "FBV1 960 24 1650000\n" {
			t.Fatal(line)
		}
		var b [1]byte
		if _, err := peer.Read(b[:]); err != io.EOF {
			t.Fatal("bad handshake leaked socket", err)
		}
	}
}

func TestFrameVideoRightClickUsesBackWithoutADB(t *testing.T) {
	s, _, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, 0)
	s.Options.FrameBus = true
	s.Control = nil
	sendInputs(t, s, []byte{4, 0}, []byte{4, 1}, touchInput(0, 77, 2, 2), touchInput(1, 77, 2, 2))
	checkInputWire(t, req, [][8]byte{{10}, {6, 0, 0, 0, 0, 0, 0, 4}, {7, 0, 0, 0, 0, 0, 0, 4}, {1, 0, 0, 4, 0, 4}, {3, 0, 0, 4, 0, 4}})
}

func TestFrameVideoMissingMappingDoesNotLaunchADB(t *testing.T) {
	t.Setenv("FRAMEBUS_DEVICES", "{}")
	t.Setenv("FRAMEBUS_VIDEO_DEVICES", `["screen-a:5555"]`)
	adb := device.ADB{Run: func(context.Context, ...string) (string, error) {
		t.Error("direct capture attempted to run ADB")
		return "", unavailable
	}}
	src, err := Open(t.Context(), new(config.Config), ".", adb, device.Device{Address: "screen-a:5555"}, device.Status{}, Options{FrameBus: true}, nil)
	if src != nil || err == nil {
		t.Fatal("missing direct source accepted")
	}
}

func TestFrameVideoCancelsPendingHandshake(t *testing.T) {
	local, peer := net.Pipe()
	defer peer.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := startFrameVideo(ctx, local, "/missing", Options{})
		done <- err
	}()
	peer.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := bufio.NewReader(peer).ReadString('\n'); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("cancelled handshake returned a source")
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown blocked on an unavailable encoder")
	}
}

func TestFrameVideoSwitchRequestsFreshHello(t *testing.T) {
	m := NewManager(new(config.Config), func(ctx context.Context, d device.Device, o Options) (*Source, error) {
		local, peer := net.Pipe()
		go peer.Write(streamFixture("raw"))
		return &Source{Video: local, Options: o, Close: func() { local.Close(); peer.Close() }}, nil
	})
	defer m.Close()
	d := device.Device{ID: "a", Address: "screen-a:5555", Enabled: true}
	o := Options{Mode: "raw"}
	token, err := m.Start(d, o, "test")
	if err != nil {
		t.Fatal(err)
	}
	s := m.Session(d.ID)
	for _, target := range []bool{true, false} {
		v, err := s.Join("test", token, false)
		if err != nil {
			t.Fatal(err)
		}
		token = ""
		o.FrameBus = target
		if result := s.Change(d, o, "test", v.ID); result["restarted"] != true {
			t.Fatal(result)
		}
		select {
		case <-v.Done:
			if !v.Interrupted {
				t.Fatal("viewer will treat source change as a deliberate stop")
			}
		default:
			t.Fatal("viewer kept stale transport capabilities")
		}
		want := "scrcpy"
		if target {
			want = "framebus"
		}
		if got := s.Snapshot("public")["video_source"]; got != want {
			t.Fatalf("got source %v, want %s", got, want)
		}
	}
	s.Stop()
	if _, ok := s.Snapshot("public")["video_source"]; ok {
		t.Fatal("stopped session reports a live source")
	}
}
