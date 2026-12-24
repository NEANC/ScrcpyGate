package mirror

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestSharedCapture exercises parallel starts, reservations, stale token rejection and isolated queue recovery.
func TestSharedCapture(t *testing.T) {
	t.Setenv("VIDEO_QUEUE_MAXSIZE", "3")
	t.Setenv("VIDEO_QUEUE_SOFT_LIMIT", "3")
	cfg, e := config.Load()
	if e != nil {
		t.Fatal(e)
	}
	var starts, closes atomic.Int32
	open := func(ctx context.Context, d device.Device, o Options) (*Source, error) {
		starts.Add(1)
		in, out := net.Pipe()
		return &Source{Video: in, Version: "3.1", Options: o, Close: func() { in.Close(); out.Close(); closes.Add(1) }}, nil
	}
	m := NewManager(cfg, open)
	defer m.Close()
	d := device.Device{ID: "id", Address: "USB1", Enabled: true}
	o := Options{Profile: "balanced", Mode: "raw", Bitrate: 3000000, FPS: 30, Size: 1280}
	var tokens [2]string
	var wg sync.WaitGroup
	for i, user := range []string{"a", "b"} {
		wg.Go(func() {
			token, e := m.Start(d, o, user)
			if e != nil {
				t.Error(e)
			}
			tokens[i] = token
		})
	}
	wg.Wait()
	if starts.Load() != 1 {
		t.Fatal("duplicate start")
	}
	alias := d
	alias.ID = "second"
	if _, e := m.Start(alias, o, "a"); e == nil {
		t.Fatal("duplicate ADB target")
	}
	s := m.Session(d.ID)
	if _, e = s.Join("b", tokens[0], false); e == nil {
		t.Fatal("wrong reservation owner")
	}
	fast, e := s.Join("a", tokens[0], false)
	if e != nil {
		t.Fatal(e)
	}
	slow, e := s.Join("b", tokens[1], false)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.Join("a", tokens[0], false); e == nil {
		t.Fatal("token replay")
	}
	for seq := 1; seq <= 7; seq++ {
		s.publish(s.source, Frame{Key: seq == 1 || seq == 7, Seq: uint32(seq), PTS: uint64(seq * 33333), Data: []byte{0, 0, 1, 0x65, 0x80}})
		select {
		case data := <-fast.Frames:
			fast.Consumed(data)
			if be.Uint32(data[8:]) != uint32(seq) {
				t.Fatal("sequence")
			}
		case <-time.After(time.Second):
			t.Fatal("blocked")
		}
	}
	if slow.Drops() == 0 {
		t.Fatal("no recovery")
	}
	select {
	case data := <-slow.Frames:
		slow.Consumed(data)
		if be.Uint32(data[8:]) != 7 {
			t.Fatal("stale delta")
		}
	default:
		t.Fatal("missing IDR")
	}
	stream := &rtc.Stream{}
	s.mu.Lock()
	s.source.RTC = stream
	s.mu.Unlock()
	s.Playing(fast, stream, true)
	s.publish(s.source, Frame{Key: true, Seq: 8, PTS: 266664, Data: []byte{0, 0, 1, 0x65, 0x80}})
	if len(fast.Frames) != 0 || len(slow.Frames) == 0 {
		t.Fatal("RTC paused the wrong viewer")
	}
	s.Playing(fast, stream, false)
	if len(fast.Frames) == 0 {
		t.Fatal("fallback missing decoder state")
	}
	if v := s.Cadence(time.Now(), 3000); v["gatewayFrames"] != 8 || v["sourcePtsGapMs"] != 33.3 {
		t.Fatal(v)
	}
	o.Size = 960
	if res := s.Change(d, o, "a", fast.ID); res["deferred"] != true || starts.Load() != 1 {
		t.Fatal("disrupted another viewer", res)
	}
	s.Leave(slow)
	s.Leave(fast)
	token, e := m.Start(d, o, "a")
	if e != nil {
		t.Fatal(e)
	}
	if token == "" {
		t.Fatal("missing reservation")
	}
	m.Expire(time.Now().Add(time.Second))
	if !s.Running() {
		t.Fatal("stopped before attach")
	}
	m.Expire(time.Now().Add(time.Minute))
	if s.Running() || closes.Load() != starts.Load() {
		t.Fatal("leaked capture", starts.Load(), closes.Load())
	}
}
