package mirror

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestStartWarmup checks that a late first frame stays usable and an invalid stream releases its reservation.
func TestStartWarmup(t *testing.T) {
	t.Setenv("SCRCPY_STREAM_START_RESPONSE_TIMEOUT", "0.25")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	var out net.Conn
	bad := false
	m := NewManager(cfg, func(_ context.Context, _ device.Device, o Options) (*Source, error) {
		in, peer := net.Pipe()
		out = peer
		if bad {
			go peer.Write(make([]byte, 12))
		}
		return &Source{Video: in, Options: o, Close: func() { in.Close(); peer.Close() }}, nil
	})
	defer m.Close()
	d := device.Device{ID: "test", Address: "usb", Enabled: true}
	start := time.Now()
	token, err := m.Start(d, Options{Mode: "raw"}, "admin")
	s := m.Session(d.ID)
	if err != nil || token == "" || time.Since(start) < 200*time.Millisecond || s.Snapshot("public")["stream_health"] != "warming" {
		t.Fatal("failed warm-up", err)
	}
	if _, err = out.Write(streamFixture("raw")); err != nil {
		t.Fatal(err)
	}
	if s.Snapshot("public")["stream_health"] != "healthy" {
		t.Fatal("late IDR ignored")
	}
	v, err := s.Join("admin", token, false)
	if err != nil {
		t.Fatal(err)
	}
	out.Close()
	select {
	case <-v.Done:
		if !v.Interrupted {
			t.Fatal("unexpected upstream loss must allow the viewer to reconnect")
		}
	case <-time.After(time.Second):
		t.Fatal("upstream loss did not wake the viewer")
	}
	bad = true
	if token, err = m.Start(d, Options{Mode: "raw"}, "admin"); err == nil || token != "" || s.Running() {
		t.Fatal("invalid stream returned a usable reservation")
	}
	snap := s.Snapshot("public")
	if snap["parse_failures"] != 1 || snap["last_error"] == "" {
		t.Fatal(snap)
	}
}

// TestSourceLag uses only elapsed time, and drops evidence across idle screens or a PTS reset.
func TestSourceLag(t *testing.T) {
	now := time.Now()
	s := &Session{}
	for i := range 9 {
		s.frames = append(s.frames, stamp{at: now.Add(time.Duration(i-8) * 100 * time.Millisecond), pts: uint64(1000 + i*40000)})
	}
	if got := s.Cadence(now, 1000)["sourceLagMs"]; got != int64(480) {
		t.Fatal("unreported upstream backlog", got)
	}
	if s.Cadence(now.Add(2*time.Second), 3000)["sourceLagMs"] != nil {
		t.Fatal("a still screen cannot establish backlog")
	}
	s.frames = append(s.frames, stamp{at: now.Add(time.Millisecond), pts: 50})
	if s.Cadence(now.Add(time.Millisecond), 1000)["sourceLagMs"] != nil {
		t.Fatal("PTS reset compared unrelated frames")
	}
}

// TestJoinRequestsSyncForEmptyCache asks a capable encoder to shorten the first-viewer wait.
func TestJoinRequestsSyncForEmptyCache(t *testing.T) {
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	local, remote := net.Pipe()
	defer local.Close()
	defer remote.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	src := &Source{Control: local, syncRequests: make(chan struct{}, 1)}
	go src.syncLoop(ctx)
	s := &Session{manager: &Manager{cfg: cfg, users: map[string]int{}}, source: src, viewers: map[string]*Viewer{}, pending: map[string]reservation{}}
	if _, err = s.Join("viewer", "", false); err != nil {
		t.Fatal(err)
	}
	remote.SetReadDeadline(time.Now().Add(time.Second))
	var packet [1]byte
	if _, err = io.ReadFull(remote, packet[:]); err != nil || packet[0] != 126 {
		t.Fatal("missing sync-frame request", packet, err)
	}
}

// TestQueueDropRequestsSyncFrame recovers a slow viewer with a bounded encoder hint.
func TestQueueDropRequestsSyncFrame(t *testing.T) {
	t.Setenv("VIDEO_QUEUE_MAXSIZE", "4")
	t.Setenv("VIDEO_QUEUE_SOFT_LIMIT", "1")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	local, remote := net.Pipe()
	defer local.Close()
	defer remote.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	src := &Source{Control: local, syncRequests: make(chan struct{}, 1)}
	go src.syncLoop(ctx)
	v := &Viewer{Frames: make(chan []byte, 4), Done: make(chan struct{}), waiting: true}
	s := &Session{manager: &Manager{cfg: cfg}, source: src, viewers: map[string]*Viewer{"viewer": v}}
	s.publish(src, Frame{Key: true, Seq: 1, Data: []byte{0, 0, 1, 0x65, 0x80}})
	s.publish(src, Frame{Seq: 2, Data: []byte{0, 0, 1, 0x41, 0x80}})
	if !v.waiting || len(v.Frames) != 0 || v.Drops() != 1 {
		t.Fatal("slow viewer was not reset", v.waiting, len(v.Frames), v.Drops())
	}
	remote.SetReadDeadline(time.Now().Add(time.Second))
	var packet [1]byte
	if _, err = io.ReadFull(remote, packet[:]); err != nil || packet[0] != 126 {
		t.Fatal("missing sync-frame request", packet, err)
	}
}

// TestDecoderRecovery requires a newer IDR even if the old GOP still fits in the cache.
func TestDecoderRecovery(t *testing.T) {
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	local, remote := net.Pipe()
	defer local.Close()
	defer remote.Close()
	src := &Source{Control: local, syncRequests: make(chan struct{}, 1)}
	v := &Viewer{ID: "viewer", Frames: make(chan []byte, 4)}
	s := &Session{manager: &Manager{cfg: cfg}, source: src, viewers: map[string]*Viewer{v.ID: v}}
	s.publish(src, Frame{Key: true, Seq: 1, Data: []byte{0, 0, 1, 0x65}})
	s.publish(src, Frame{Seq: 2, Data: []byte{0, 0, 1, 0x41}})
	s.Prime(v)
	if !v.waiting || len(v.Frames) != 0 || len(src.syncRequests) != 1 {
		t.Fatal("the browser rejects replayed sequence numbers")
	}
	s.publish(src, Frame{Key: true, Seq: 3, Data: []byte{0, 0, 1, 0x65}})
	if v.waiting || len(v.Frames) != 1 {
		t.Fatal("missing fresh IDR")
	}
	frame := <-v.Frames
	v.Consumed(frame)
	if be.Uint32(frame[8:]) != 3 {
		t.Fatal("stale IDR")
	}
	// An unpatched server may only reset the encoder for an exclusive viewer.
	src.syncRequests = nil
	s.pending = map[string]reservation{"reserved": {until: time.Now().Add(time.Minute)}}
	s.Prime(v)
	delete(s.pending, "reserved")
	s.viewers["other"] = &Viewer{}
	s.Prime(v)
	delete(s.viewers, "other")
	if !s.lastReset.IsZero() {
		t.Fatal("reset interrupted another viewer or reservation")
	}
	s.Prime(v)
	var b [1]byte
	remote.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := remote.Read(b[:]); err != nil || b[0] != 17 {
		t.Fatal("missing single-viewer video reset", b, err)
	}
	reset := s.lastReset
	s.Prime(v)
	if s.lastReset != reset {
		t.Fatal("duplicate video reset")
	}
	s.manager.readers.Wait()
}

// TestStillFallback models a ReDroid encoder that only applies a sync request on its next output.
func TestStillFallback(t *testing.T) {
	t.Setenv("VIDEO_QUEUE_MAXSIZE", "24")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	src := &Source{RTC: &rtc.Stream{}, syncRequests: make(chan struct{}, 1)}
	v := &Viewer{ID: "rtc", playing: true, Frames: make(chan []byte, 24)}
	s := &Session{manager: &Manager{cfg: cfg}, source: src, viewers: map[string]*Viewer{v.ID: v}}
	var next, requests uint32
	for seq := uint32(1); seq <= 28; seq++ {
		s.publish(src, Frame{Seq: seq, Key: seq == 1 || seq == next, Data: []byte{1}})
		select {
		case <-src.syncRequests:
			requests++
			next = seq + 2
		default:
		}
	}
	s.Playing(v, src.RTC, false)
	if v.waiting || requests != 1 || len(v.Frames) != 29-int(next) {
		t.Fatalf("no complete chain for a static screen: waiting=%v, requests=%d", v.waiting, requests)
	}
	for seq := next; seq <= 28; seq++ {
		data := <-v.Frames
		if be.Uint32(data[8:]) != seq || (data[5]&1 != 0) != (seq == next) {
			t.Fatalf("incomplete fallback at frame %d", seq)
		}
	}
}

// TestIdleRejoinWithoutCache models a static ReDroid screen after its last complete GOP overflowed.
func TestIdleRejoinWithoutCache(t *testing.T) {
	t.Setenv("VIDEO_QUEUE_MAXSIZE", "2")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager(cfg, func(_ context.Context, _ device.Device, o Options) (*Source, error) {
		in, peer := net.Pipe()
		go peer.Write(streamFixture("raw"))
		return &Source{Video: in, Options: o, syncRequests: make(chan struct{}, 1), Close: func() { in.Close(); peer.Close() }}, nil
	})
	defer m.Close()
	d := device.Device{ID: "redroid", Address: "redroid:5555", Enabled: true}
	o := Options{Mode: "raw"}
	token, err := m.Start(d, o, "a")
	if err != nil {
		t.Fatal(err)
	}
	s := m.Session(d.ID)
	v, err := s.Join("a", token, false)
	if err != nil {
		t.Fatal(err)
	}
	first := s.source
	for seq := uint32(3); seq <= 4; seq++ {
		s.publish(first, Frame{Seq: seq, Data: []byte{0, 0, 1, 0x41}})
	}
	pending, err := m.Start(d, o, "b")
	if err != nil || s.source != first {
		t.Fatal("interrupted a viewer", err)
	}
	s.Leave(v)
	other, err := m.Start(d, o, "c")
	if err != nil || s.source != first {
		t.Fatal("interrupted a reservation", err)
	}
	s.Disconnect("b", "", pending, false)
	s.Disconnect("c", "", other, false)
	token, err = m.Start(d, o, "a")
	if err != nil || s.source == first {
		t.Fatal("idle capture has no decodable first frame", err)
	}
	v, err = s.Join("a", token, false)
	if err != nil || len(v.Frames) == 0 {
		t.Fatal("no initial frame after rejoin", err)
	}
	s.Leave(v)
	if v.Interrupted {
		t.Fatal("a deliberate disconnect must stay stopped")
	}
	next := s.source
	if _, err = m.Start(d, o, "a"); err != nil || s.source != next {
		t.Fatal("discarded a usable cache", err)
	}
}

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
		return &Source{Video: in, Options: o, Close: func() { in.Close(); out.Close(); closes.Add(1) }}, nil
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
