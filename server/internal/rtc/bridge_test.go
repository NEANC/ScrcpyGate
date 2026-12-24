package rtc

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"net"
	"os"
	"os/exec"
	"path/filepath"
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
		reply, e := a.Answer(ctx, "watch", msg.SDP, restart, nil)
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
	if _, e = a.Answer(ctx, "peer", "invalid", false, nil); e == nil {
		t.Fatal("invalid offer")
	}
	a.Close()
	test, e := net.ListenPacket("udp4", "127.0.0.1:"+strconv.Itoa(port))
	if e != nil {
		t.Fatal("gateway still bound", e)
	}
	test.Close()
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
