package mirror

import (
	"io"
	"net"
	"testing"
	"time"
)

// TestAutoFanout counts every recipient even when only the controller supplies feedback.
func TestAutoFanout(t *testing.T) {
	r := rateState{ceiling: 3000000, target: 3000000, budget: 8000000}
	for i, want := range []int{3000000, 3000000, 2600000, 2000000} {
		if got := r.decide(i+1, false, true, time.Now()); got != want {
			t.Fatalf("%d viewers: %d, want %d", i+1, got, want)
		}
	}
}

// TestRateEvidence stops privileging missing or stale controller feedback on both transports.
func TestRateEvidence(t *testing.T) {
	now := time.Now()
	r := rateState{ceiling: 4000000, target: 4000000, budget: 8000000, prefer: true}
	owner := &Viewer{ID: "a", User: "user", Frames: make(chan []byte, 1)}
	other := &Viewer{ID: "b", Frames: make(chan []byte, 1)}
	viewers := map[string]*Viewer{"a": owner, "b": other}
	other.feedback = feedback{received: now, bad: 2}
	for _, f := range []feedback{{}, {received: now.Add(-evidenceAge)}, {received: now, media: true, mediaAt: now.Add(-evidenceAge)}} {
		owner.feedback = f
		if got := r.evaluate(now, traffic{}, viewers, "user", "a"); got != 2800000 {
			t.Errorf("missing or stale controller ignored congestion: %v, %d", f, got)
		}
	}
	// A socket ACK cannot replace a missing RTC media interval.
	s := &Session{source: &Source{rate: &r}, viewers: viewers}
	token := s.Probe(owner, now)
	s.Dispatched(owner, token, now)
	s.Ack(owner, token, now.Add(time.Millisecond), true, nil)
	if got := r.evaluate(now.Add(time.Millisecond), traffic{}, viewers, "user", "a"); got != 2800000 {
		t.Errorf("RTC socket ACK hid spectator congestion: %d", got)
	}
	owner.feedback = feedback{received: now}
	other.Frames <- nil
	if r.evaluate(now, traffic{}, viewers, "user", "a") != 2800000 {
		t.Fatal("ignored full spectator queue")
	}
}

// TestRateControl sends one actual bitrate command and checks controller priority, fanout and measured congestion.
func TestRateControl(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	src := &Source{Control: a, rate: &rateState{ceiling: 4000000, target: 4000000, budget: 8000000, prefer: true}}
	primary := &Viewer{ID: "a", User: "viewer", linked: "controller", Frames: make(chan []byte, 2)}
	other := &Viewer{ID: "b", User: "viewer", Frames: make(chan []byte, 2)}
	session := &Session{source: src, viewers: map[string]*Viewer{"a": primary, "b": other}, manager: &Manager{Owner: func(string) (string, string) { return "viewer", "controller" }}}
	now := time.Now()
	for i := 0; i < 2; i++ {
		for _, v := range session.viewers {
			token := session.Probe(v, now)
			if token == "" {
				t.Fatal("missing probe")
			}
			session.Dispatched(v, token, now)
			session.Ack(v, "unrelated", now.Add(time.Second), false, nil)
			delay := time.Millisecond * 10
			if v == other {
				delay = time.Millisecond * 500
			}
			session.Ack(v, token, now.Add(delay), false, nil)
		}
		now = now.Add(time.Second)
	}
	if other.feedback.bad != 2 || primary.feedback.bad != 0 {
		t.Fatal("incorrect ACK")
	}
	session.adjust(src, now)
	if src.rate.target != 4000000 {
		t.Fatal("controller priority")
	}
	src.rate.prefer = false
	read := func(want uint32) {
		t.Helper()
		done := make(chan struct{})
		go func() { defer close(done); session.adjust(src, now) }()
		b.SetReadDeadline(time.Now().Add(time.Second))
		var msg [5]byte
		if _, e := io.ReadFull(b, msg[:]); e != nil || msg[0] != 125 || be.Uint32(msg[1:]) != want {
			t.Fatal("encoder command", msg, e)
		}
		<-done
		if src.rate.target != int(want) {
			t.Fatal("not committed")
		}
	}
	read(2800000)
	src.rate.prefer = true
	src.rate.budget = 2000000
	now = now.Add(2 * time.Second)
	read(1000000)
	session.Sent(5000000)
	now = now.Add(3 * time.Second)
	read(700000)
	src.rate.budget = 8000000
	now = now.Add(2 * time.Second)
	session.adjust(src, now)
	if src.rate.target != 700000 {
		t.Fatal("sample counted twice")
	}
}

// TestRateIntervals ignores empty browser windows and bounds the delay baseline to the current path.
func TestRateIntervals(t *testing.T) {
	v := &Viewer{ID: "a", Frames: make(chan []byte, 1)}
	s := &Session{source: &Source{rate: &rateState{}}, viewers: map[string]*Viewer{"a": v}}
	now := time.Now()
	for i, loss := range []int{0, 3, 4, -1, 0} {
		token := s.Probe(v, now)
		s.Dispatched(v, token, now)
		s.Ack(v, token, now.Add(time.Millisecond), true, map[string]int{"received": 90, "lost": loss})
		if v.feedback.bad != []int{0, 1, 2, 2, 0}[i] {
			t.Fatal(i, v.feedback.bad)
		}
		now = now.Add(time.Second)
	}
}

// TestEncoderOvershoot distinguishes a single large IDR from a sustained violation of the preset.
func TestEncoderOvershoot(t *testing.T) {
	now := time.Now()
	r := rateState{ceiling: 1000000, target: 1000000, budget: 8000000}
	viewers := map[string]*Viewer{"a": {Frames: make(chan []byte, 1)}}
	s := Session{viewers: viewers, source: &Source{rate: &r}}
	s.measure(now)
	for i, bps := range []int{2000000, 900000, 1800000, 1800000, 1050000, 1050000} {
		now = now.Add(3 * time.Second)
		s.total += uint64(bps) * 3 / 8
		s.measure(now)
		r.target = r.evaluate(now, s.traffic, viewers, "", "")
		if want := []int{1000000, 1000000, 1000000, 700000, 700000, 700000}[i]; r.target != want {
			t.Fatalf("window %d: got %d, want %d", i, r.target, want)
		}
	}
}

// TestMeasuredEgress uses completed writes, not copies projected from a shared capture.
func TestMeasuredEgress(t *testing.T) {
	now := time.Now()
	src := &Source{Options: Options{Bitrate: 3000000}}
	s := &Session{source: src, viewers: map[string]*Viewer{"a": {Frames: make(chan []byte, 1)}, "b": {Frames: make(chan []byte, 1)}}}
	s.measure(now)
	s.total = 1125000
	s.Sent(375000)
	s.Sent(750000)
	now = now.Add(3 * time.Second)
	s.measure(now)
	if sample := s.Cadence(now, 1000); sample["egressKbps"] != 3000 || sample["encodedKbps"] != 3000 || sample["targetKbps"] != 3000 {
		t.Fatal("unexpected fixed-mode measurements", sample)
	}
	r := rateState{target: 2000000, ceiling: 4000000, budget: 4000000}
	if got := r.evaluate(now, s.traffic, s.viewers, "", ""); got != r.target {
		t.Fatal("cut based on projected fanout", got)
	}
	now = now.Add(3 * time.Second)
	s.Sent(2000000)
	s.measure(now)
	if got := r.evaluate(now, s.traffic, s.viewers, "", ""); got != 1400000 {
		t.Fatal("missed actual egress", got)
	}
	now = now.Add(3 * time.Second)
	s.measure(now)
	if s.Snapshot("device")["egress_bps"] != 0 {
		t.Fatal("stale egress on idle screen")
	}
}

// TestBufferedPlayback accepts fresh, bounded backlog even when the network reports no loss.
func TestBufferedPlayback(t *testing.T) {
	for _, rtc := range []bool{false, true} {
		now := time.Now()
		r := &rateState{ceiling: 2000000, target: 2000000, budget: 8000000, prefer: true}
		v := &Viewer{ID: "slow", Frames: make(chan []byte, 1)}
		s := &Session{source: &Source{rate: r}, viewers: map[string]*Viewer{v.ID: v}}
		for i, lag := range []int{99999, 500, 0, 700, 800, 0} {
			token := s.Probe(v, now)
			s.Dispatched(v, token, now)
			s.Ack(v, token, now.Add(time.Millisecond), rtc, map[string]int{"received": 60, "lost": 0, "backlogMs": lag})
			now = now.Add(time.Second)
			got := r.evaluate(now, traffic{}, s.viewers, "", "")
			if (got < r.target) != (i == 4) {
				t.Fatalf("rtc=%t sample=%d target=%d", rtc, i, got)
			}
			if i == 4 {
				s.viewers["owner"] = &Viewer{ID: "owner", User: "u", Frames: make(chan []byte, 1), feedback: feedback{received: now}}
				if r.evaluate(now, traffic{}, s.viewers, "u", "owner") != r.target {
					t.Fatal("spectator backlog overrode healthy controller")
				}
				delete(s.viewers, "owner")
			}
		}
	}
}

// TestRecovery keeps the minimum below the preset when there is insufficient bandwidth per viewer.
func TestRecovery(t *testing.T) {
	r := rateState{ceiling: 2200000, budget: 800000, target: 500000}
	now := time.Now()
	if v := r.decide(12, true, false, now); v != 100000 {
		t.Fatal(v)
	}
	if v := r.decide(1, false, true, now.Add(time.Second)); v != 500000 {
		t.Fatal("cooldown", v)
	}
	if v := r.decide(1, false, true, now.Add(6*time.Second)); v != 700000 {
		t.Fatal("recovery", v)
	}
}
