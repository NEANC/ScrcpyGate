package mirror

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
)

// Start a real source against local sockets, without running ADB or Android.
func TestMappedSourceUsesLocalInputSocket(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("FrameBus requires a UID 0 server peer")
	}
	dir := t.TempDir()
	l, err := net.Listen("unix", filepath.Join(dir, "input.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	t.Setenv("FRAMEBUS_DEVICES", fmt.Sprintf(`{"screen-a:5555":%q}`, dir))
	got := make(chan [24]byte, 1)
	go func() {
		c, e := l.Accept()
		if e != nil {
			return
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(3 * time.Second))
		// INP1 greeting, 1280x720 GET_SIZE reply, and two success statuses.
		c.Write([]byte{'I', 'N', 'P', '1', 0, 5, 0, 2, 208, 0, 0})
		var wire [24]byte
		if _, e = io.ReadFull(c, wire[:]); e == nil {
			got <- wire
		}
	}()
	adb := device.ADB{Run: func(ctx context.Context, args ...string) (string, error) {
		if strings.Contains(strings.Join(args, " "), "app_process") {
			<-ctx.Done()
		}
		return "", nil
	}, Dial: func(context.Context, string, string) (net.Conn, error) {
		local, peer := net.Pipe()
		t.Cleanup(func() { peer.Close() })
		return local, nil
	}}
	src, err := startADB(t.Context(), new(config.Config), ".", adb, device.Device{Address: "screen-a:5555"}, "", "auto", Options{Mode: "raw"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	sendInputs(t, src, keyInput(0, 4), keyInput(1, 4))
	select {
	case wire := <-got:
		if wire != [24]byte{10, 8: 6, 15: 4, 16: 7, 23: 4} {
			t.Fatalf("unexpected wire %x", wire)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("input did not reach the mapped socket")
	}
}
