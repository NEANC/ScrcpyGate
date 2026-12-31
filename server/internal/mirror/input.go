package mirror

import (
	"context"
	"io"
	"net"
	"slices"
	"time"
)

// R16b may take a full polling interval to greet a new client. Only
// the initial, side-effect-free greeting gets the longer deadline.
const inputGreetingDeadline = 2 * time.Second
const inputDeadline = 500 * time.Millisecond

// INP1 opcodes. All unused request fields must be zero.
const (
	inpDown       = 1
	inpMove       = 2
	inpUp         = 3
	inpCancel     = 4
	inpKeyDown    = 6
	inpKeyUp      = 7
	inpReleaseAll = 8
	inpKeepAlive  = 9
	inpGetSize    = 10
)

// Source.writer owns the connection and all input state. A gesture that
// starts on scrcpy stays there until all of its fingers and keys are up.
type frameInput struct {
	dial          func() (net.Conn, error)
	conn          net.Conn
	retry, last   time.Time
	closed        bool
	width, height uint16
	fingers       map[uint64]byte
	keys          map[uint32]bool
	fallbackKeys  []uint32
}

func (f *frameInput) held() bool {
	return len(f.fingers)+len(f.keys) > 0
}

func (f *frameInput) reset() {
	if f.conn != nil {
		f.conn.Close()
		f.conn = nil
	}
	clear(f.fingers)
	clear(f.keys)
	f.retry = time.Now().Add(time.Second)
}

// ready may fall back only before any side-effecting request is sent.
func (f *frameInput) ready() bool {
	if f.conn != nil {
		return true
	}
	if time.Now().Before(f.retry) {
		return false
	}
	c, err := f.dial()
	if err != nil {
		f.reset()
		return false
	}
	f.conn = c
	var buf [4]byte
	if c.SetDeadline(time.Now().Add(inputGreetingDeadline)) != nil || !readInput(c, buf[:]) || string(buf[:]) != "INP1" ||
		f.request([8]byte{inpGetSize}) != nil || !readInput(c, buf[:]) {
		f.reset()
		return false
	}
	w, h := be.Uint16(buf[:]), be.Uint16(buf[2:])
	if w == 0 || h == 0 || w > 8192 || h > 8192 || uint32(w)*uint32(h) > 16777216 {
		f.reset()
		return false
	}
	f.width, f.height = w, h
	f.fingers = make(map[uint64]byte)
	f.keys = make(map[uint32]bool)
	return true
}

func readInput(c net.Conn, b []byte) bool {
	_, err := io.ReadFull(c, b)
	return err == nil
}

// A missing reply is ambiguous. Discard held state, close to cancel on
// Android, and never replay that request or its trailing MOVE/UP packets.
func (f *frameInput) request(p [8]byte) error {
	var reply [1]byte
	if f.conn.SetDeadline(time.Now().Add(inputDeadline)) == nil {
		if n, e := f.conn.Write(p[:]); e == nil && n == len(p) && readInput(f.conn, reply[:]) && reply[0] == 0 {
			f.last = time.Now()
			return nil
		}
	}
	f.reset()
	if reply[0] == 4 { // Do not bypass another INP1 owner's exclusive gesture.
		f.retry = time.Time{}
	}
	return unavailable
}

func inputCoordinate(raw []byte, from, to uint16) uint16 {
	x := int64(int32(be.Uint32(raw)))
	return uint16(min(int64(to)-1, max(0, x*int64(to)/int64(from))))
}

func (f *frameInput) touch(p []byte) error {
	id := be.Uint64(p[2:])
	slot, down := f.fingers[id]
	if p[1] == 3 {
		clear(f.fingers)
		return f.request([8]byte{inpCancel})
	}
	if p[1] == 0 {
		if down || len(f.fingers) >= 10 {
			return unavailable
		}
		var used [10]bool
		for _, i := range f.fingers {
			used[i] = true
		}
		slot = byte(slices.Index(used[:], false))
	} else if !down {
		return nil
	}
	w, h := be.Uint16(p[18:]), be.Uint16(p[20:])
	if w == 0 || h == 0 || p[1] > 2 {
		return unavailable
	}
	op := [3]byte{inpDown, inpUp, inpMove}[p[1]]
	msg := [8]byte{op, slot}
	be.PutUint16(msg[2:], inputCoordinate(p[10:], w, f.width))
	be.PutUint16(msg[4:], inputCoordinate(p[14:], h, f.height))
	if err := f.request(msg); err != nil {
		return err
	}
	if p[1] == 1 {
		delete(f.fingers, id)
	} else {
		f.fingers[id] = slot
	}
	return nil
}

func (s *Source) startFrameInputLocked() bool {
	return len(s.touches) == 0 && len(s.input.fallbackKeys) == 0 && s.input.ready()
}

func (s *Source) sendKeyLocked(p []byte) error {
	f := s.input
	code := be.Uint32(p[2:])
	if code == 0 || code > 304 {
		return s.writeLocked(p)
	}
	i := slices.Index(f.fallbackKeys, code)
	if p[1] == 1 && !f.keys[code] && i < 0 {
		return nil
	}
	// INP1 synthesizes modifiers on its own and has no key repeat field.
	if f.keys[code] || be.Uint64(p[6:]) == 0 && s.startFrameInputLocked() {
		if p[1] == 0 && f.keys[code] {
			return nil
		}
		msg := [8]byte{inpKeyDown}
		if p[1] == 1 {
			msg[0] = inpKeyUp
		}
		be.PutUint16(msg[6:], uint16(code))
		if err := f.request(msg); err != nil {
			return err
		}
		if p[1] == 1 {
			delete(f.keys, code)
		} else {
			f.keys[code] = true
		}
		return nil
	}
	if err := s.writeLocked(p); err != nil {
		return err
	}
	if p[1] == 0 && i < 0 {
		f.fallbackKeys = append(f.fallbackKeys, code)
	}
	if p[1] == 1 {
		f.fallbackKeys = slices.Delete(f.fallbackKeys, i, i+1)
	}
	return nil
}

func (f *frameInput) release(s *Source) {
	if f.held() {
		f.request([8]byte{inpReleaseAll})
		clear(f.fingers)
		clear(f.keys)
	}
	if len(f.fallbackKeys) > 0 {
		var releases []byte
		for _, code := range slices.Backward(f.fallbackKeys) {
			key := [14]byte{0, 1}
			be.PutUint32(key[2:], code)
			releases = append(releases, key[:]...)
		}
		f.fallbackKeys = nil
		if s.writeLocked(releases) != nil {
			s.Control.Close()
		}
	}
}

// Android drops an idle session after 30 seconds and a held input after 5.
// Close idle sockets proactively and keep a long press alive until release.
func (s *Source) inputLoop(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	f := s.input
	for {
		select {
		case <-ctx.Done():
			s.writer.Lock()
			f.closed = true
			f.close()
			s.writer.Unlock()
			return
		case <-ticker.C:
			s.writer.Lock()
			if f.held() {
				f.request([8]byte{inpKeepAlive})
			} else if f.conn != nil && time.Since(f.last) > 20*time.Second {
				f.close()
			}
			s.writer.Unlock()
		}
	}
}

func (f *frameInput) close() {
	if f.conn != nil {
		f.conn.SetWriteDeadline(time.Now().Add(inputDeadline))
		f.conn.Write([]byte{0})
		f.reset()
		f.retry = time.Time{}
	}
}
