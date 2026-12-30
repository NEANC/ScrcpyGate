package mirror

import (
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"time"
)

const shareStep = 100000
const evidenceAge = 2500 * time.Millisecond

type rateState struct {
	ceiling, target, budget, fanout int
	prefer                          bool
	used, hold, next                time.Time
	done                            chan struct{}
}
type traffic struct {
	at              time.Time
	bytes, sent     uint64
	encoded, egress [2]int
	windows         int
	missing         bool
	slowSource      bool
}

// Sent counts successful WS video writes, including startup replays, independently of queue removal.
func (s *Session) Sent(n int) { s.wsBytes.Add(uint64(n)) }

// measure samples the same interval for encoder output and all viewer transports under s.mu.
func (s *Session) measure(now time.Time) {
	t := &s.traffic
	if len(s.viewers) == 0 {
		*t = traffic{}
		return
	}
	delta := now.Sub(t.at)
	if delta < 2900*time.Millisecond {
		return
	}
	sent, valid := s.wsBytes.Load(), true
	if bridge := s.source.RTC; bridge != nil {
		out, ok := bridge.Sent()
		sent += out
		valid = ok
	}
	if !t.at.IsZero() {
		bps := func(n uint64) int { return int(float64(n) * 8 / delta.Seconds()) }
		t.encoded = [2]int{bps(s.total - t.bytes), t.encoded[0]}
		t.egress = [2]int{-1, t.egress[0]}
		if valid && !t.missing && sent >= t.sent {
			t.egress[0] = bps(sent - t.sent)
		}
		t.windows++
		lag, active := s.sourceLag(now)
		t.slowSource = active && lag >= 350*time.Millisecond
	}
	t.at, t.bytes, t.sent, t.missing = now, s.total, sent, !valid
}

type feedback struct {
	token                   string
	sent, received, mediaAt time.Time
	baseline                time.Duration
	floor, bad              int
	drops                   uint64
	media                   bool
}

// Probe selects a viewer only when feedback cannot displace a queued frame.
func (s *Session) Probe(v *Viewer, now time.Time) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	f := &v.feedback
	if s.source == nil || s.source.rate == nil || s.viewers[v.ID] != v || len(v.Frames) != 0 || f.token != "" && now.Sub(f.sent) <= 3*time.Second {
		return ""
	}
	f.token = storage.Token(12)
	f.sent = time.Time{}
	return f.token
}

// Dispatched measures the path after the actual socket write, excluding local queueing.
func (s *Session) Dispatched(v *Viewer, token string, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if v.feedback.token == token {
		v.feedback.sent = now
	}
}

// Ack accepts a single matching response. RTC reports must describe a nonempty, bounded interval.
func (s *Session) Ack(v *Viewer, token string, now time.Time, rtc bool, media map[string]int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f := &v.feedback
	if token == "" || token != f.token || f.sent.IsZero() || s.viewers[v.ID] != v {
		return
	}
	f.token = ""
	if now.Sub(f.received) >= evidenceAge {
		f.bad = 0
	}
	f.received = now
	if f.media != rtc {
		f.media = rtc
		f.bad = 0
		f.baseline = 0
		f.floor = 0
		f.mediaAt = time.Time{}
	}
	var bad bool
	if rtc {
		if now.Sub(f.mediaAt) >= evidenceAge {
			f.bad = 0
		}
		received, a := media["received"]
		lost, b := media["lost"]
		if !a || !b || received < 0 || lost < 0 || received > 1000000 || lost > 1000000 || received+lost == 0 {
			return
		}
		f.mediaAt = now
		rtt := media["rttMs"]
		rising := false
		if rtt > 0 && rtt <= 60000 {
			if f.floor == 0 || rtt < f.floor {
				f.floor = rtt
			}
			rising = rtt > f.floor+100
		}
		jitter, nack := media["jitterMs"], media["nack"]
		noisy := jitter >= 30 && jitter <= 60000 || nack >= 3 && nack <= 100000
		loss := float64(lost) / float64(received+lost)
		bad = lost >= 3 && loss > 0.025 || lost >= 2 && loss >= 0.01 && (rising || noisy) || rising && noisy
	} else {
		rtt := now.Sub(f.sent)
		if f.baseline == 0 || rtt < f.baseline {
			f.baseline = rtt
		}
		bad = rtt > f.baseline+120*time.Millisecond || rtt > 450*time.Millisecond
	}
	lag := media["backlogMs"]
	if bad || lag >= 350 && lag <= 60000 {
		f.bad = min(3, f.bad+1)
	} else {
		f.bad = 0
	}
}

// decide cuts immediately for congestion, but grows only after a cooling-off period.
func (r *rateState) decide(count int, bad, healthy bool, now time.Time) int {
	limit := min(r.ceiling, max(shareStep, r.budget/max(1, count)/shareStep*shareStep))
	if bad {
		r.hold = now.Add(5 * time.Second)
		return min(limit, max(min(500000, r.ceiling, r.target), r.target*7/10/shareStep*shareStep))
	}
	if r.target >= limit {
		r.hold = now.Add(3 * time.Second)
		return limit
	}
	if healthy && !now.Before(r.hold) {
		r.hold = now.Add(2 * time.Second)
		return min(limit, r.target+max(200000, r.target/400000*shareStep))
	}
	return r.target
}

// fresh requires a valid media sample for RTC, where a socket ACK alone cannot describe loss.
func (f *feedback) fresh(now time.Time) bool {
	if f.media {
		return now.Sub(f.mediaAt) < evidenceAge
	}
	return now.Sub(f.received) < evidenceAge
}

// evaluate shares the target across all viewers and checks the actual outbound rate.
func (r *rateState) evaluate(now time.Time, t traffic, viewers map[string]*Viewer, user, client string) int {
	n := len(viewers)
	if n == 0 {
		r.fanout = 0
		return r.target
	}
	if n < r.fanout && r.hold.After(now.Add(2*time.Second)) {
		r.hold = now.Add(2 * time.Second)
	}
	r.fanout = n
	var controller *Viewer
	if r.prefer && client != "" && n > 1 {
		for _, v := range viewers {
			if !v.Grid && v.User == user && (v.ID == client || v.linked == client) {
				if controller != nil {
					controller = nil
					break
				}
				controller = v
			}
		}
		if controller != nil && !controller.feedback.fresh(now) {
			controller = nil
		}
	}
	// Tolerate isolated keyframes. A misbehaving encoder can exceed the preset even on an idle uplink.
	overshoot := min(t.encoded[0], t.encoded[1]) > r.ceiling*12/10
	// Older bridges lack counters. Keep a conservative estimate only for control, never for display.
	for i, out := range t.egress {
		if out < 0 {
			t.egress[i] = t.encoded[i] * n
		}
	}
	bad := t.at != r.used && (t.slowSource || overshoot || t.egress[0] > r.budget*11/10)
	known, healthy := false, false
	missed, weak, strong := 0, 0, 0
	for _, v := range viewers {
		f := &v.feedback
		drops := v.Drops()
		queued := drops > f.drops || len(v.Frames) >= cap(v.Frames)
		bad = bad || queued
		f.drops = drops
		if controller != nil && v != controller {
			continue
		}
		supported := !f.received.IsZero()
		known = known || supported
		fresh := f.fresh(now)
		if f.media {
			if fresh && f.bad >= 2 {
				weak++
			}
			if fresh && f.bad == 0 {
				strong++
			}
		} else {
			if fresh && f.bad >= 2 {
				bad = true
			}
			if supported && f.token != "" && !f.sent.IsZero() && now.Sub(f.sent) > 1500*time.Millisecond {
				missed++
				continue
			}
		}
		healthy = healthy || fresh && f.bad == 0 && !queued
	}
	bad = bad || weak >= 2 || weak == 1 && strong < 2 || missed > 1 || missed == 1 && !healthy
	out := max(t.egress[0], t.egress[1])
	healthy = t.windows > 0 && weak == 0 && (healthy || !known) && max(t.encoded[0], t.encoded[1]) <= r.ceiling &&
		out <= r.budget*85/100 && (t.windows >= 2 || out <= r.budget/2)
	return r.decide(n, bad, healthy, now)
}

// adjust commits only an acknowledged write to the very same Android process.
func (s *Session) adjust(src *Source, now time.Time) {
	r := src.rate
	var user, client string
	if r.prefer && s.manager.Owner != nil {
		user, client = s.manager.Owner(s.id)
	}
	s.mu.Lock()
	if src != s.source {
		s.mu.Unlock()
		return
	}
	s.measure(now)
	if now.Before(r.next) {
		s.mu.Unlock()
		return
	}
	target := r.evaluate(now, s.traffic, s.viewers, user, client)
	if target == r.target {
		r.used = s.traffic.at
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	msg := [5]byte{125}
	be.PutUint32(msg[1:], uint32(target))
	if src.Send(msg[:]) != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if src == s.source {
		r.target = target
		r.used = s.traffic.at
		r.next = now.Add(1900 * time.Millisecond)
	}
}

// monitorRate runs once per auto encoder, independent of viewer count.
func (s *Session) monitorRate(src *Source) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-src.rate.done:
			return
		case now := <-tick.C:
			s.adjust(src, now)
		}
	}
}
