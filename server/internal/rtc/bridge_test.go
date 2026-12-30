package rtc

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestBridge runs this branch's Pion gateway and device ICE handshake on an ephemeral loopback port.
func TestBridge(t *testing.T) {
	if os.Getenv("SG_RTC_INTEROP") != "1" {
		t.Skip("enable SG_RTC_INTEROP to build the separate Pion module")
	}
	root := t.TempDir()
	host := filepath.Join(root, "sg-bridge.exe")
	cmd := exec.Command("go", "-C", "../../../rtc", "build", "-o", host, ".")
	if b, e := cmd.CombinedOutput(); e != nil {
		t.Fatal(e, string(b))
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	pc, e := net.ListenPacket("udp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	port := pc.LocalAddr().(*net.UDPAddr).Port
	pc.Close()
	t.Setenv("SG_RTC_LOOPBACK", "1")
	t.Setenv("SG_RTC_IPS", "127.0.0.1")
	t.Setenv("SG_RTC_UDP_PORT", strconv.Itoa(port))
	t.Setenv("SG_RTC_ICE_JSON", "[]")
	cfg, e := config.Load()
	if e != nil {
		t.Fatal(e)
	}
	var hub Hub
	a, sdp, e := hub.open(ctx, cfg, host)
	if e != nil || !strings.Contains(sdp, "m=video") {
		t.Fatal("start", e)
	}
	defer a.Close()
	b, _, e := hub.open(ctx, cfg, host)
	if e != nil {
		t.Fatal(e)
	}
	defer b.Close()
	if a.pipe != b.pipe || a.id == b.id {
		t.Fatal("not multiplexed")
	}
	b.Close()
	agent, e := launch(host, "device", "01abc123")
	if e != nil {
		t.Fatal(e)
	}
	defer agent.stop()
	if e = a.offer(ctx, agent, sdp); e != nil {
		t.Fatal("device ICE", e)
	}
	browser := filepath.Join(root, "viewer.exe")
	cmd = exec.Command("go", "-C", "../../../rtc", "build", "-o", browser, "../server/internal/rtc/testdata/viewer.go")
	if b, e := cmd.CombinedOutput(); e != nil {
		t.Fatal(e, string(b))
	}
	viewer, e := launch(browser)
	if e != nil {
		t.Fatal(e)
	}
	defer viewer.stop()
	for _, restart := range []bool{false, true} {
		msg, e := viewer.wait(ctx, viewer.events, "offer", 10*time.Second)
		if e != nil {
			t.Fatal("offer", restart, e)
		}
		reply, e := a.Answer(ctx, "watch", msg.SDP, restart)
		if e != nil || !strings.Contains(reply, "m=video") {
			t.Fatal("viewer answer", restart, e)
		}
		if e = viewer.send(Message{"type": "answer", "sdp": reply}); e != nil {
			t.Fatal(e)
		}
	}
	if _, e = viewer.wait(ctx, viewer.events, "done", 3*time.Second); e != nil {
		t.Fatal("ICE restart", e)
	}
	a.Detach("watch")
	// A departed viewer's DTLS traffic must survive the next report, without counting the device.
	until := time.Now().Add(2500 * time.Millisecond)
	for {
		if sent, ok := a.Sent(); ok && sent > 0 {
			break
		}
		if time.Now().After(until) {
			t.Fatal("missing ICE egress after detach")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, e = a.Answer(ctx, "peer", "invalid", false); e == nil {
		t.Fatal("invalid offer")
	}
	a.Close()
	test, e := net.ListenPacket("udp4", "127.0.0.1:"+strconv.Itoa(port))
	if e != nil {
		t.Fatal("gateway still bound", e)
	}
	test.Close()
}

// TestDefaultPreference keeps explicit WebSocket and device restrictions authoritative.
func TestDefaultPreference(t *testing.T) {
	t.Setenv("SG_RTC_TARGET", "")
	t.Setenv("SCRCPYGATE_WS_ONLY", "false")
	t.Setenv("SG_RTC_ENABLED", "true")
	c, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !Enabled(c, "redroid:5555") || Enabled(c, "*") || Enabled(c, "") || Enabled(c.Encoder(`{"webrtc":false}`), "redroid:5555") {
		t.Fatal("expected WebRTC for a selected device unless explicitly disabled")
	}
	t.Setenv("SG_RTC_ENABLED", "false")
	if Enabled(c.Encoder(`{"webrtc":true}`), "redroid:5555") {
		t.Fatal("global disable ignored")
	}
}

// TestDevicePreference preserves deployment target restrictions and the master WebSocket switch.
func TestDevicePreference(t *testing.T) {
	t.Setenv("SG_RTC_TARGET", "serial")
	t.Setenv("SG_RTC_ENABLED", "true")
	c, e := config.Load()
	if e != nil {
		t.Fatal(e)
	}
	if !Enabled(c, "serial") || Enabled(c, "other") || Enabled(c.Encoder(`{"webrtc":false}`), "serial") {
		t.Fatal("opt-in")
	}
	t.Setenv("SCRCPYGATE_WS_ONLY", "true")
	if Enabled(c, "serial") {
		t.Fatal("forced websocket")
	}
}

// TestBridgeOptions checks the non-default port written to the gateway and safe browser diagnostics.
func TestBridgeOptions(t *testing.T) {
	t.Setenv("SG_RTC_UDP_PORT", "15552")
	t.Setenv("SG_RTC_PUBLIC_PORT", "")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	for _, port := range []int{15552, 16985} {
		if port != 15552 {
			t.Setenv("SG_RTC_PUBLIC_PORT", strconv.Itoa(port))
		}
		in, out := io.Pipe()
		p := &pipe{stdin: out, done: make(chan struct{}), pending: map[string]chan event{}}
		s := &Stream{cfg: cfg, pipe: p, id: "fake"}
		go func() {
			defer in.Close()
			var m Message
			if json.NewDecoder(in).Decode(&m) != nil {
				return
			}
			if m["public_port"] != float64(port) {
				t.Error("unexpected mapped port", m["public_port"])
			}
			p.mu.Lock()
			p.pending[m["id"].(string)] <- event{Type: "answer", Peer: "watch", SDP: "ok"}
			p.mu.Unlock()
		}()
		if _, err := s.Answer(t.Context(), "watch", "test", false); err != nil {
			t.Fatal(err)
		}
		out.Close()
	}
	for err, want := range map[error]string{errors.New("private device detail"): "upstream_prepare", ErrUpstreamVideo: "upstream_video", errUpstreamICE: "upstream_ice", errUpstreamTimeout: "upstream_ice_timeout"} {
		if got := FallbackReason(err); got != want {
			t.Fatal(got)
		}
	}
}

// TestShellQuote preserves argument boundaries in the Android shell command.
func TestShellQuote(t *testing.T) {
	for input, want := range map[string]string{
		"/data/local/tmp/sg-rtc-id": "'/data/local/tmp/sg-rtc-id'",
		"a'b":                       "'a'\\''b'",
	} {
		if got := shellQuote(input); got != want {
			t.Fatalf("shellQuote(%q) = %q, want %q", input, got, want)
		}
	}
}

// TestLaunchStreamUsesSignalingProtocol checks bidirectional signaling and close handling.
func TestLaunchStreamUsesSignalingProtocol(t *testing.T) {
	local, remote := net.Pipe()
	defer remote.Close()
	p := launchStream(local)
	written := make(chan Message, 1)
	go func() {
		var m Message
		if err := json.NewDecoder(remote).Decode(&m); err == nil {
			written <- m
		}
	}()
	if err := p.send(Message{"type": "offer", "sdp": "test"}); err != nil {
		t.Fatal(err)
	}
	select {
	case m := <-written:
		if m["type"] != "offer" || m["sdp"] != "test" {
			t.Fatalf("unexpected request %#v", m)
		}
	case <-time.After(time.Second):
		t.Fatal("stream did not write signaling request")
	}
	if _, err := remote.Write([]byte("{\"type\":\"connected\"}\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := p.wait(t.Context(), p.events, "connected", time.Second); err != nil {
		t.Fatal(err)
	}
	p.stop()
	select {
	case <-p.done:
	default:
		t.Fatal("stream reader remained open after stop")
	}
}

// TestPackagedBridge resolves the native executable when launched without the preview script.
func TestPackagedBridge(t *testing.T) {
	root := t.TempDir()
	t.Setenv("SG_RTC_BRIDGE", "")
	t.Setenv("SG_RTC_AGENT", "")
	t.Setenv("SG_RTC_AGENT_AMD64", "")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(root, "bin")
	if err = os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	name := "sg-bridge"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	for _, file := range []string{name, "sg-android-amd64"} {
		if err = os.WriteFile(filepath.Join(bin, file), nil, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if !Installed(cfg, root) {
		t.Fatal("packaged RTC helpers missing")
	}
}
