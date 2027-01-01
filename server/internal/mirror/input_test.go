package mirror

import (
	"bytes"
	"context"
	"io"
	"net"
	"slices"
	"testing"
	"testing/synctest"
	"time"
)

type controlBuffer struct {
	net.Conn
	data bytes.Buffer
}

func (c *controlBuffer) SetWriteDeadline(time.Time) error { return nil }
func (c *controlBuffer) Write(p []byte) (int, error)      { return c.data.Write(p) }

func touchInput(action byte, id uint64, x, y int32) []byte {
	p := make([]byte, 32)
	p[0], p[1] = 2, action
	be.PutUint64(p[2:], id)
	be.PutUint32(p[10:], uint32(x))
	be.PutUint32(p[14:], uint32(y))
	be.PutUint16(p[18:], 640)
	be.PutUint16(p[20:], 360)
	return p
}

func keyInput(action byte, code uint32) []byte {
	p := make([]byte, 14)
	p[1] = action
	be.PutUint32(p[2:], code)
	return p
}

func sendInputs(t *testing.T, s *Source, packets ...[]byte) {
	t.Helper()
	session := &Session{source: s}
	for _, p := range packets {
		if err := session.Send(p, func() bool { return true }); err != nil {
			t.Fatalf("send %x: %v", p, err)
		}
	}
}

func TestCancelReleasesAllPointersAndIgnoresLateUp(t *testing.T) {
	c := new(controlBuffer)
	s := &Source{Control: c}
	sendInputs(t, s, touchInput(0, 42, 100, 80), touchInput(2, 42, 101, 81))
	c.data.Reset()
	sendInputs(t, s, touchInput(3, 42, 102, 82), touchInput(1, 42, 100, 80))
	if s.hasTouches() || !bytes.Equal(c.data.Bytes(), touchInput(1, 42, 101, 81)) {
		t.Fatalf("scrcpy after cancel: %x", c.data.Bytes())
	}
}

// inputPeer runs a single INP1 session. A negative status simulates losing
// the reply after Android has already consumed a command.
func inputPeer(t *testing.T, greeting string, size [4]byte, status int) (*Source, *controlBuffer, chan [8]byte) {
	t.Helper()
	c := new(controlBuffer)
	req := make(chan [8]byte, 64)
	local, remote := net.Pipe()
	t.Cleanup(func() { local.Close(); remote.Close() })
	go func() {
		defer remote.Close()
		for i := range len(greeting) {
			if _, e := remote.Write([]byte{greeting[i]}); e != nil {
				return
			}
		}
		for {
			var p [8]byte
			if _, e := io.ReadFull(remote, p[:1]); e != nil {
				return
			}
			if p[0] == 0 {
				req <- p
				return
			}
			if _, e := io.ReadFull(remote, p[1:]); e != nil {
				return
			}
			req <- p
			if p[0] == 10 {
				if _, e := remote.Write([]byte{0}); e != nil {
					return
				}
				if _, e := remote.Write(size[:]); e != nil {
					return
				}
			} else {
				if status < 0 {
					return
				}
				if _, e := remote.Write([]byte{byte(status)}); e != nil {
					return
				}
			}
		}
	}()
	s := &Source{Control: c, input: &frameInput{dial: func() (net.Conn, error) { return local, nil }}}
	return s, c, req
}

func checkInputWire(t *testing.T, req chan [8]byte, want [][8]byte) {
	t.Helper()
	var got [][8]byte
	for len(req) > 0 {
		got = append(got, <-req)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("INP1 got %x, want %x", got, want)
	}
}

func TestFrameInputScalesMultitouchAndPreservesOtherControls(t *testing.T) {
	s, c, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, 0)
	mouse := ^uint64(1)
	if err := (&Session{source: s}).Send(touchInput(0, mouse, 100, 100), func() bool { return false }); err == nil {
		t.Fatal("unauthorized input")
	}
	sendInputs(t, s, touchInput(0, mouse, 320, 180), touchInput(0, 1002, -1, 360), touchInput(2, 1002, 64, 32), touchInput(1, mouse, 10, 11), touchInput(0, 1003, 40, 41), []byte{5}, keyInput(0, 113), touchInput(3, 1002, 0, 0), touchInput(1, 1002, 80, 60))
	if !s.hasTouches() {
		t.Fatal("lease expiry must see held keys after pointer cancel")
	}
	sendInputs(t, s, keyInput(0, 31), keyInput(1, 31), keyInput(1, 113))
	if s.hasTouches() {
		t.Fatal("keys still held")
	}
	checkInputWire(t, req, [][8]byte{{10}, {1, 0, 2, 128, 1, 104}, {1, 1, 0, 0, 2, 207}, {2, 1, 0, 128, 0, 64}, {3, 0, 0, 20, 0, 22}, {1, 0, 0, 80, 0, 82}, {6, 0, 0, 0, 0, 0, 0, 113}, {4}, {6, 0, 0, 0, 0, 0, 0, 31}, {7, 0, 0, 0, 0, 0, 0, 31}, {7, 0, 0, 0, 0, 0, 0, 113}})
	if !bytes.Equal(c.data.Bytes(), []byte{5}) {
		t.Fatalf("unexpected scrcpy controls %x", c.data.Bytes())
	}
}

func TestFrameInputReleasesLeaseAndDropsStaleInput(t *testing.T) {
	s, c, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, 0)
	sendInputs(t, s, touchInput(0, 7, 1, 2), keyInput(0, 304))
	(&Session{source: s}).ReleaseTouches()
	sendInputs(t, s, touchInput(1, 7, 1, 2), keyInput(1, 304))
	if s.hasTouches() || c.data.Len() != 0 {
		t.Fatalf("stale events sent via scrcpy: %x", c.data.Bytes())
	}
	checkInputWire(t, req, [][8]byte{{10}, {1, 0, 0, 2, 0, 4}, {6, 0, 0, 0, 0, 0, 1, 48}, {8}})
}

func TestFrameInputSlowGreeting(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		local, peer := net.Pipe()
		defer local.Close()
		defer peer.Close()
		s := &Source{Options: Options{FrameBus: true}, input: &frameInput{dial: func() (net.Conn, error) { return local, nil }}}
		go func() {
			// Some Android hosts accept a new client on the next one-second poll.
			time.Sleep(950 * time.Millisecond)
			defer peer.Close()
			if _, err := io.WriteString(peer, "INP1"); err != nil {
				return
			}
			for _, op := range []byte{inpGetSize, inpDown, inpUp} {
				var msg [8]byte
				if _, err := io.ReadFull(peer, msg[:]); err != nil || msg[0] != op {
					t.Errorf("expected %d, got %x: %v", op, msg, err)
					return
				}
				reply := []byte{0}
				if op == inpGetSize {
					reply = []byte{0, 5, 0, 2, 208}
				}
				if _, err := peer.Write(reply); err != nil {
					t.Error(err)
					return
				}
			}
		}()
		sendInputs(t, s, touchInput(0, 1, 3, 4), touchInput(1, 1, 3, 4))
	})
}

func TestFrameInputSilentGreetingTimesOut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		local, peer := net.Pipe()
		defer local.Close()
		defer peer.Close()
		f := &frameInput{dial: func() (net.Conn, error) { return local, nil }}
		start := time.Now()
		if f.ready() || f.conn != nil || time.Since(start) > 3*time.Second {
			t.Fatal("unbounded or accepted silent input peer")
		}
	})
}

func TestFrameInputInvalidHandshakeFallsBackBeforeSending(t *testing.T) {
	for _, tt := range []struct {
		hello string
		size  [4]byte
	}{{"BUSY", [4]byte{}}, {"INP1", [4]byte{0, 0, 0, 1}}, {"INP1", [4]byte{32, 0, 32, 0}}} {
		s, c, req := inputPeer(t, tt.hello, tt.size, 0)
		down := touchInput(0, 8, 13, 14)
		up := touchInput(1, 8, 13, 14)
		sendInputs(t, s, down, up)
		if !bytes.Equal(c.data.Bytes(), append(down, up...)) {
			t.Fatalf("fallback got %x", c.data.Bytes())
		}
		if tt.hello == "BUSY" {
			checkInputWire(t, req, nil)
		} else {
			checkInputWire(t, req, [][8]byte{{10}})
		}
	}
}

func TestFrameInputLostAckDoesNotReplay(t *testing.T) {
	for _, status := range []int{-1, 3, 4} {
		s, c, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, status)
		if err := s.Send(touchInput(0, 7, 1, 2)); err == nil {
			t.Fatal("failed injection accepted")
		}
		sendInputs(t, s, touchInput(2, 7, 2, 3), touchInput(1, 7, 2, 3))
		if c.data.Len() != 0 || s.hasTouches() {
			t.Fatalf("replayed failed gesture: %x", c.data.Bytes())
		}
		checkInputWire(t, req, [][8]byte{{10}, {1, 0, 0, 2, 0, 4}})
		if status < 0 {
			sendInputs(t, s, keyInput(0, 4))
			s.releaseTouches()
			if !bytes.Equal(c.data.Bytes(), append(keyInput(0, 4), keyInput(1, 4)...)) {
				t.Fatalf("new gesture fallback + release: %x", c.data.Bytes())
			}
		}
	}
}

func TestFrameInputKeepsHoldsAndClosesWithCapture(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, c, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, 0)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go s.inputLoop(ctx)
		sendInputs(t, s, keyInput(0, 4))
		time.Sleep(6*time.Second + time.Millisecond)
		cancel()
		synctest.Wait()
		checkInputWire(t, req, [][8]byte{{10}, {6, 0, 0, 0, 0, 0, 0, 4}, {9}, {9}, {9}, {0}})
		if s.hasTouches() || s.Send(touchInput(0, 1, 1, 1)) == nil || c.data.Len() != 0 {
			t.Fatal("old capture accepted input after disconnect")
		}
	})
}

func TestFrameInputUnavailableStaysOnScrcpyUntilGestureEnds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, c, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, 0)
		connect := s.input.dial
		s.input.dial = func() (net.Conn, error) { return nil, net.ErrClosed }
		down, move, up := touchInput(0, 2, 1, 1), touchInput(2, 2, 2, 2), touchInput(1, 2, 3, 3)
		sendInputs(t, s, down)
		s.input.dial = connect
		time.Sleep(2 * time.Second)
		sendInputs(t, s, move, up, down, up)
		if !bytes.Equal(c.data.Bytes(), bytes.Join([][]byte{down, move, up}, nil)) {
			t.Fatalf("fallback gesture: %x", c.data.Bytes())
		}
		checkInputWire(t, req, [][8]byte{{10}, {1, 0, 0, 2, 0, 2}, {3, 0, 0, 6, 0, 6}})
	})
}

func TestFrameInputPointerLimitAndSlotReuse(t *testing.T) {
	s, c, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, 0)
	for id := uint64(40); id < 50; id++ {
		sendInputs(t, s, touchInput(0, id, 1, 1))
	}
	for _, id := range []uint64{40, 50} {
		if s.Send(touchInput(0, id, 1, 1)) == nil {
			t.Fatalf("accepted duplicate or eleventh pointer %d", id)
		}
	}
	sendInputs(t, s, touchInput(1, 44, 1, 1), touchInput(0, 50, 1, 1))
	s.releaseTouches()
	if c.data.Len() != 0 || s.hasTouches() {
		t.Fatal("unexpected fallback or lingering hold")
	}
	checkInputWire(t, req, [][8]byte{
		{10}, {1, 0, 0, 2, 0, 2}, {1, 1, 0, 2, 0, 2}, {1, 2, 0, 2, 0, 2}, {1, 3, 0, 2, 0, 2}, {1, 4, 0, 2, 0, 2},
		{1, 5, 0, 2, 0, 2}, {1, 6, 0, 2, 0, 2}, {1, 7, 0, 2, 0, 2}, {1, 8, 0, 2, 0, 2}, {1, 9, 0, 2, 0, 2},
		{3, 4, 0, 2, 0, 2}, {1, 4, 0, 2, 0, 2}, {8},
	})
}

func TestFrameInputMetadataAndUnsupportedKeysRemainOnScrcpy(t *testing.T) {
	s, c, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, 0)
	down := keyInput(0, 67)
	down[13] = 1
	controls := [][]byte{down, keyInput(1, 67), keyInput(0, 305), keyInput(1, 305), {1, 0, 0, 0, 1, 'x'}}
	sendInputs(t, s, controls...)
	if !bytes.Equal(c.data.Bytes(), bytes.Join(controls, nil)) {
		t.Fatalf("changed scrcpy control %x", c.data.Bytes())
	}
	checkInputWire(t, req, nil)
}

func TestDirectInputReopensStaleConnectionBeforeFirstTouch(t *testing.T) {
	s, _, req := inputPeer(t, "INP1", [4]byte{5, 0, 2, 208}, 0)
	s.Options.FrameBus = true
	s.Control = nil
	old, dead := net.Pipe()
	defer old.Close()
	dead.Close()
	s.input.conn = old
	s.input.width, s.input.height = 1280, 720
	s.input.fingers = make(map[uint64]byte)
	s.input.keys = make(map[uint32]bool)
	sendInputs(t, s, touchInput(0, 77, 2, 2), touchInput(1, 77, 2, 2))
	checkInputWire(t, req, [][8]byte{{10}, {1, 0, 0, 4, 0, 4}, {3, 0, 0, 4, 0, 4}})
}
