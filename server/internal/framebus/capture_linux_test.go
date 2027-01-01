package framebus

import (
	"encoding/binary"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestFrameBusCaptureSealedSlot(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("the Android peer must have UID 0")
	}
	dir := t.TempDir()
	listener, e := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(dir, "capture.sock"), Net: "unix"})
	if e != nil {
		t.Fatal(e)
	}
	defer listener.Close()
	fd, e := unix.MemfdCreate("frame-test", unix.MFD_ALLOW_SEALING)
	if e != nil {
		t.Fatal(e)
	}
	defer unix.Close(fd)
	if _, e = unix.Write(fd, []byte{240, 7, 3, 13, 6, 202, 0, 0}); e != nil {
		t.Fatal(e)
	}
	if _, e = unix.FcntlInt(uintptr(fd), unix.F_ADD_SEALS, 0x17); e != nil {
		t.Fatal(e)
	}
	done := make(chan error, 1)
	go func() {
		c, e := listener.AcceptUnix()
		if e != nil {
			done <- e
			return
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(3 * time.Second))
		c.WriteMsgUnix([]byte{1}, unix.UnixRights(fd), nil)
		var op [1]byte
		if _, e = io.ReadFull(c, op[:]); e != nil || op[0] != 4 {
			done <- errProtocol
			return
		}
		var b [56]byte
		copy(b[:], "FB02")
		for i, n := range []uint32{2, 1, 3, 8, 7} {
			binary.BigEndian.PutUint32(b[(i+1)*4:], n)
		}
		c.Write(b[:])
		c.WriteMsgUnix([]byte{2}, unix.UnixRights(fd), nil)
		var end [2]byte
		if _, e = io.ReadFull(c, end[:]); e != nil || end != [2]byte{5, 0} {
			done <- errProtocol
			return
		}
		done <- nil
	}()
	img, e := Capture(dir)
	if e != nil {
		t.Fatal(e)
	}
	if img.Rect.Dx() != 2 || img.RGBAAt(0, 0).R != 240 || img.RGBAAt(1, 0).B != 202 || img.RGBAAt(1, 0).A != 255 {
		t.Fatal(img)
	}
	if e = <-done; e != nil {
		t.Fatal(e)
	}
}

// Opt in on a Linux host with a real mapped device. This test issues no gestures.
func TestLiveFrameBus(t *testing.T) {
	dir := os.Getenv("FRAMEBUS_TEST_DIR")
	if dir == "" {
		t.Skip("set FRAMEBUS_TEST_DIR to a private R16b socket directory")
	}
	for range 3 {
		img, e := Capture(dir)
		if e != nil {
			t.Fatal(e)
		}
		t.Log("RGB frame", img.Rect)
	}
	c, e := Dial(filepath.Join(dir, "input.sock"), time.Second)
	if e != nil {
		t.Fatal(e)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(time.Second))
	var greeting [4]byte
	if _, e = io.ReadFull(c, greeting[:]); e != nil || string(greeting[:]) != "INP1" {
		t.Fatal(e, greeting)
	}
	c.Write([]byte{10, 0, 0, 0, 0, 0, 0, 0})
	var reply [5]byte
	if _, e = io.ReadFull(c, reply[:]); e != nil || reply[0] != 0 {
		t.Fatal(e, reply)
	}
	t.Log("input", binary.BigEndian.Uint16(reply[1:]), binary.BigEndian.Uint16(reply[3:]))
	c.Write([]byte{0})
}
