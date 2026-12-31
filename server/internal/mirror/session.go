package mirror

import (
	"context"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type M = map[string]any
type Manager struct {
	mu        sync.Mutex
	cfg       *config.Config
	open      func(context.Context, device.Device, Options) (*Source, error)
	ctx       context.Context
	cancel    context.CancelFunc
	readers   sync.WaitGroup
	sessions  map[string]*Session
	targets   map[string]*Session
	users     map[string]int
	OnStop    func(string)
	OnViewers func(string, int)
	Owner     func(string) (string, string)
}
type reservation struct {
	user  string
	until time.Time
}
type Session struct {
	mu                   sync.Mutex
	manager              *Manager
	id, target           string
	source               *Source
	options              Options
	viewers              map[string]*Viewer
	notifying            bool
	pending              map[string]reservation
	idle, started        time.Time
	epoch                uint64
	cache                [][]byte
	cached               int
	legacySPS, legacyPPS []byte
	frames               []stamp
	last                 Frame
	total                uint64
	wsBytes              atomic.Uint64
	traffic              traffic
	lastKey              int64
	firstFrame           chan struct{}
	warmUntil            time.Time
	lastReset            time.Time
	lastError            string
	parseFailures        int
	discarded            int
	resyncs              int
	peak                 int
}
type Viewer struct {
	ID, User, Token string
	Grid            bool
	Joined          time.Time
	linked          string
	renewed         time.Time
	feedback        feedback
	Frames          chan []byte
	Done            chan struct{}
	Interrupted     bool // Read only after Done closes.
	drops           atomic.Uint64
	queued          atomic.Int64
	waiting         bool
	playing         bool
}
type stamp struct {
	at   time.Time
	work time.Duration
	pts  uint64
	seq  uint32
}

var unavailable = errors.New("stream unavailable")
var ErrLimit = errors.New("too many video connections")

// NewManager owns capture lifetimes independently of the HTTP requests that start them.
func NewManager(c *config.Config, open func(context.Context, device.Device, Options) (*Source, error)) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{ctx: ctx, cancel: cancel, cfg: c, open: open, sessions: map[string]*Session{}, targets: map[string]*Session{}, users: map[string]int{}}
}

// CacheBytes reports shared join caches only once per device.
func (m *Manager) CacheBytes() int {
	total := 0
	for _, s := range m.all() {
		s.mu.Lock()
		total += s.cached
		s.mu.Unlock()
	}
	return total
}

// Session returns the existing slot without creating one on a read-only request.
func (m *Manager) Session(id string) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sessions[id]
}

// all copies slot references without holding the global mutex during device I/O.
func (m *Manager) all() []*Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	slots := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		slots = append(slots, s)
	}
	return slots
}

// Start reserves a viewer and serializes launches only for the affected target.
func (m *Manager) Start(d device.Device, o Options, user string) (string, error) {
	if !d.Enabled || d.ID == "" || d.Address == "" {
		return "", unavailable
	}
	m.mu.Lock()
	if m.ctx.Err() != nil {
		m.mu.Unlock()
		return "", unavailable
	}
	s := m.sessions[d.ID]
	if s == nil {
		s = &Session{manager: m, id: d.ID, viewers: map[string]*Viewer{}, pending: map[string]reservation{}}
		m.sessions[d.ID] = s
	}
	m.mu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	s.purge(now)
	if len(s.pending) >= 256 {
		return "", ErrLimit
	}
	if s.source != nil {
		// A static screen may never produce another IDR after the cache overflows.
		idle := len(s.viewers)+len(s.pending) == 0
		missingGOP := s.source.RTC == nil && s.lastKey != 0 && len(s.cache) == 0
		if s.target != strings.ToLower(d.Address) || idle && (s.options != o || missingGOP) {
			s.stopLocked()
		}
	}
	if s.source == nil {
		if e := s.launch(d, o); e != nil {
			return "", e
		}
	}
	token := storage.Token(24)
	ttl := time.Duration(max(1, m.cfg.Int("MIRROR_VIEWER_RESERVATION_TTL", 15))) * time.Second
	wait := max(0, time.Until(s.warmUntil))
	s.pending[token] = reservation{user, time.Now().Add(ttl + wait)}
	s.idle = time.Time{}
	if ready := s.firstFrame; ready != nil && wait > 0 {
		// The reader needs this lock to publish the first IDR or report an early failure.
		s.mu.Unlock()
		select {
		case <-ready:
		case <-time.After(wait):
		case <-m.ctx.Done():
		}
		s.mu.Lock()
		if _, ok := s.pending[token]; !ok || m.ctx.Err() != nil {
			return "", unavailable
		}
		s.pending[token] = reservation{user, time.Now().Add(ttl)}
	}
	return token, nil
}

// launch claims the physical address until both sockets and the ADB forward have been released.
func (s *Session) launch(d device.Device, o Options) error {
	m := s.manager
	key := strings.ToLower(d.Address)
	m.mu.Lock()
	if m.ctx.Err() != nil || m.targets[key] != nil {
		m.mu.Unlock()
		return unavailable
	}
	m.targets[key] = s
	m.mu.Unlock()
	src, e := m.open(m.ctx, d, o)
	if e != nil {
		m.mu.Lock()
		delete(m.targets, key)
		m.mu.Unlock()
		return e
	}
	s.target = key
	s.source = src
	if src.Options.FrameBus {
		// FBV1 always uses framed H.264, including for saved legacy profiles.
		o.Mode, o.FrameBus = "raw", true
	}
	s.options = o
	s.epoch++
	s.started = time.Now()
	s.lastError, s.parseFailures, s.discarded, s.resyncs = "", 0, 0, 0
	s.warmUntil = s.started
	s.lastReset = time.Time{}
	// RTC negotiation needs the browser to receive its reservation first.
	if src.RTC == nil && o.Mode != "legacy" {
		bound := min(30.0, max(0.25, m.cfg.Float("SCRCPY_STREAM_HEALTH_TIMEOUT", 5)))
		wait := min(bound, max(0.25, m.cfg.Float("SCRCPY_STREAM_START_RESPONSE_TIMEOUT", 0.5)))
		s.warmUntil = s.started.Add(time.Duration(wait * float64(time.Second)))
		s.firstFrame = make(chan struct{})
	}
	if src.rate != nil {
		m.readers.Go(func() { s.monitorRate(src) })
	}
	m.readers.Go(func() {
		err := ReadStream(src.Video, src.Options.Mode, func(f Frame) { s.publish(src, f) })
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.source == src {
			s.lastError = "视频连接已断开"
			if errors.Is(err, invalidStream) {
				s.parseFailures++
				s.discarded++
				s.lastError = "视频数据格式无效"
			} else {
				for _, v := range s.viewers {
					v.Interrupted = true
				}
			}
			s.stopLocked()
		}
	})
	return nil
}

// signalStartup releases all callers waiting on this capture generation.
func (s *Session) signalStartup() {
	if s.firstFrame != nil {
		close(s.firstFrame)
		s.firstFrame = nil
	}
}

// stopLocked invalidates the old source before allowing another launch.
func (s *Session) stopLocked() { s.closeSource(false) }

// closeSource can preserve a single viewer over a live quality change.
func (s *Session) closeSource(restart bool) {
	if s.source == nil {
		return
	}
	src := s.source
	s.signalStartup()
	s.source = nil
	if src.rate != nil {
		close(src.rate.done)
	}
	for _, v := range s.viewers {
		if restart {
			v.playing = false
			v.feedback = feedback{drops: v.Drops()}
			v.drain()
		} else {
			s.leave(v)
		}
	}
	clear(s.pending)
	s.cache = nil
	s.cached = 0
	s.legacySPS = nil
	s.legacyPPS = nil
	s.frames = nil
	s.last = Frame{}
	s.total = 0
	s.wsBytes.Store(0)
	s.traffic = traffic{}
	s.lastKey = 0
	s.peak = 0
	src.releaseTouches()
	src.Close()
	m := s.manager
	m.mu.Lock()
	delete(m.targets, s.target)
	m.mu.Unlock()
	if !restart && m.OnStop != nil {
		m.OnStop(s.id)
	}
}

// Stop terminates this capture, including outstanding viewer reservations.
func (s *Session) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopLocked()
}

// Close cancels startup handshakes and drains the video readers.
func (m *Manager) Close() {
	m.cancel()
	for _, s := range m.all() {
		s.Stop()
	}
	m.readers.Wait()
}

// Running reports the active transport state.
func (s *Session) Running() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.source != nil }

// purge expires only unused registrations, preserving a fresh page's right to attach.
func (s *Session) purge(now time.Time) {
	for token, r := range s.pending {
		if !r.until.After(now) {
			delete(s.pending, token)
		}
	}
}

// Expire enforces the disconnect grace and start reservation deadlines.
func (m *Manager) Expire(now time.Time) {
	grace := time.Duration(max(0, m.cfg.Int("MIRROR_VIEWER_DISCONNECT_GRACE", 5))) * time.Second
	for _, s := range m.all() {
		if !s.mu.TryLock() {
			continue
		}
		s.purge(now)
		if s.source != nil && s.source.rate == nil {
			s.measure(now)
		}
		if src := s.source; src != nil && m.Owner != nil && src.hasTouches() {
			if user, _ := m.Owner(s.id); user == "" {
				src.releaseTouches()
			}
		}
		if len(s.viewers)+len(s.pending) == 0 && (s.idle.IsZero() || now.Sub(s.idle) >= grace) {
			s.stopLocked()
		}
		s.mu.Unlock()
	}
}

// Join consumes the matching token exactly once and primes the new queue with a contiguous GOP.
func (s *Session) Join(user, token string, grid bool) (*Viewer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purge(time.Now())
	if s.source == nil || token != "" && s.pending[token].user != user {
		return nil, unavailable
	}
	m := s.manager
	m.mu.Lock()
	if n := m.cfg.Int("MAX_VIDEO_CONNECTIONS_PER_USER", 12); n > 0 && m.users[user] >= n {
		m.mu.Unlock()
		return nil, ErrLimit
	}
	m.users[user]++
	m.mu.Unlock()
	delete(s.pending, token)
	v := &Viewer{Joined: time.Now(), ID: storage.Token(16), User: user, Token: token, Grid: grid, Frames: make(chan []byte, min(2048, max(1, m.cfg.Int("VIDEO_QUEUE_MAXSIZE", 24)))), Done: make(chan struct{}), waiting: true}
	s.viewers[v.ID] = v
	s.viewersChanged()
	s.idle = time.Time{}
	s.prime(v)
	return v, nil
}

// leave releases the per-user quota once and wakes any blocked sender.
func (s *Session) leave(v *Viewer) {
	if s.viewers[v.ID] != v {
		return
	}
	delete(s.viewers, v.ID)
	s.viewersChanged()
	close(v.Done)
	m := s.manager
	m.mu.Lock()
	m.users[v.User]--
	if m.users[v.User] == 0 {
		delete(m.users, v.User)
	}
	m.mu.Unlock()
	if len(s.viewers) == 0 {
		s.idle = time.Now()
	}
}

// viewersChanged coalesces concurrent joins and leaves without holding the capture lock during permission checks.
func (s *Session) viewersChanged() {
	if s.notifying || s.manager.OnViewers == nil {
		return
	}
	s.notifying = true
	s.manager.readers.Go(func() {
		s.mu.Lock()
		for {
			count := len(s.viewers)
			s.mu.Unlock()
			s.manager.OnViewers(s.id, count)
			s.mu.Lock()
			if count == len(s.viewers) {
				break
			}
		}
		s.notifying = false
		s.mu.Unlock()
	})
}

// Leave is safe to call after an administrator disconnected a viewer.
func (s *Session) Leave(v *Viewer) { s.mu.Lock(); defer s.mu.Unlock(); s.leave(v) }

// Disconnect removes one matching viewer or pending reservation, optionally stopping an empty session.
func (s *Session) Disconnect(user, id, token string, idle bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purge(time.Now())
	found := false
	if token != "" && s.pending[token].user == user {
		delete(s.pending, token)
		found = true
	}
	for _, v := range s.viewers {
		if (user == "" || user == v.User) && (id != "" && v.ID == id || token != "" && id == "" && v.Token == token) && (token == "" || v.Token == token) {
			s.leave(v)
			found = true
			break
		}
	}
	if idle {
		if len(s.viewers)+len(s.pending) > 0 {
			return false
		}
		s.stopLocked()
		return true
	}
	return found
}

// Change defers disruptive restarts while another viewer is connected or reserved.
func (s *Session) Change(d device.Device, o Options, user, client string) M {
	return s.change(d, o, user, client, false)
}

// Restart allows one viewer to stay on the same transport and defers shared streams.
func (s *Session) Restart(d device.Device, o Options) M { return s.change(d, o, "", "", true) }

// change checks viewer counts and switches the source under one session lock.
func (s *Session) change(d device.Device, o Options, user, client string, force bool) M {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purge(time.Now())
	count := len(s.viewers) + len(s.pending)
	result := M{"ok": true, "effective": o, "restarted": false, "deferred": false, "viewer_count": count}
	if s.source == nil || !force && o == s.options {
		return result
	}
	v := s.viewers[client]
	if count > 1 || len(s.pending) > 0 || !force && count == 1 && (v == nil || v.User != user) {
		result["deferred"] = true
		result["effective"] = s.options
		return result
	}
	sourceChanged := s.options.FrameBus != o.FrameBus
	if sourceChanged {
		// A different upstream changes both the video hello and input capabilities.
		for _, viewer := range s.viewers {
			viewer.Interrupted = true
		}
	}
	s.closeSource(!sourceChanged && s.options.Mode == o.Mode)
	if e := s.launch(d, o); e != nil {
		for _, v := range s.viewers {
			s.leave(v)
		}
		if s.manager.OnStop != nil {
			s.manager.OnStop(s.id)
		}
		result["ok"] = false
		return result
	}
	s.idle = time.Now()
	result["restarted"] = true
	return result
}

// Watchers returns private connection identifiers only to administrative callers.
func (s *Session) Watchers() []M {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []M{}
	for _, v := range s.viewers {
		out = append(out, M{"username": v.User, "client_id": v.ID, "id": v.ID, "grid": v.Grid, "connected_at": v.Joined.Unix(), "drops": v.Drops(), "queue_size": len(v.Frames), "queue_bytes": v.queued.Load(), "needs_keyframe": v.waiting})
	}
	return out
}

// Bind links a control channel only to the same account's regular video viewer.
func (s *Session) Bind(user, id, control string) *Viewer {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.viewers[id]
	if v == nil || v.User != user || v.Grid {
		return nil
	}
	v.linked = control
	return v
}

// Renew records only actual device input from the linked control channel.
func (s *Session) Renew(v *Viewer, control string, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if v != nil && s.viewers[v.ID] == v && v.linked == control {
		v.renewed = now
	}
}

// LastInput returns the last authorized interaction for the viewer timer.
func (s *Session) LastInput(v *Viewer) time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return v.renewed
}

// Controller selects the live control connection associated with the target video.
func (s *Session) Controller(id string) (string, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.viewers[id]
	if v == nil {
		return "", ""
	}
	if v.linked != "" {
		return v.User, v.linked
	}
	return v.User, v.ID
}

// ReleaseTouches is called while lease changes and incoming input are serialized.
func (s *Session) ReleaseTouches() {
	s.mu.Lock()
	src := s.source
	s.mu.Unlock()
	if src != nil {
		src.releaseTouches()
	}
}

// Send writes a validated user control message only to the current transport.
func (s *Session) Send(data []byte, allowed func() bool) error {
	if !ValidControl(data) {
		return errors.New("invalid control message")
	}
	s.mu.Lock()
	src := s.source
	s.mu.Unlock()
	if src == nil || !allowed() {
		return unavailable
	}
	return src.Send(data)
}

// Bridge returns the current helper and capture generation without retaining the session lock.
func (s *Session) Bridge() (*rtc.Stream, uint64, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.source == nil {
		return nil, s.epoch, ""
	}
	return s.source.RTC, s.epoch, s.source.Fallback
}

// Playing suspends only this viewer’s WS queue once its browser confirms live WebRTC playback.
func (s *Session) Playing(v *Viewer, stream *rtc.Stream, on bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.source == nil || s.source.RTC != stream || s.viewers[v.ID] != v || v.playing == on {
		return
	}
	v.playing = on
	if on {
		v.drain()
	} else {
		s.prime(v)
	}
}

// Drops reports this viewer's independent queue overflows.
func (v *Viewer) Drops() uint64 { return v.drops.Load() }

// Consumed accounts for a frame removed by the socket writer.
func (v *Viewer) Consumed(b []byte) { v.queued.Add(-int64(len(b))) }

// drain discards an incomplete decode chain before waiting for the next IDR.
func (v *Viewer) drain() {
	v.waiting = true
	for {
		select {
		case b := <-v.Frames:
			v.Consumed(b)
		default:
			return
		}
	}
}

// prime assumes the caller holds the session lock and only enqueues a complete cache.
func (s *Session) prime(v *Viewer) {
	v.drain()
	if len(s.cache) == 0 || len(s.cache) > cap(v.Frames) {
		if s.source != nil {
			s.source.RequestSyncFrame()
		}
		return
	}
	for _, data := range s.cache {
		v.queued.Add(int64(len(data)))
		v.Frames <- data
	}
	v.waiting = false
}

// recoverViewer waits for a new IDR. Established browsers reject previously seen sequence numbers.
func (s *Session) recoverViewer(v *Viewer) {
	v.drain()
	src := s.source
	if src.RequestSyncFrame() || src.RTC != nil || len(s.viewers) != 1 || len(s.pending) != 0 {
		return
	}
	// Stock scrcpy can only restart the encoder. Never do this on a shared capture.
	now := time.Now()
	if now.Sub(s.lastReset).Seconds() < s.manager.cfg.Float("VIDEO_RESET_COOLDOWN", 0.75) {
		return
	}
	s.lastReset = now
	s.manager.readers.Go(func() { src.Send([]byte{17}) })
}

// Prime handles a decoder reset without disrupting anyone else's queue.
func (s *Session) Prime(v *Viewer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.source != nil && s.viewers[v.ID] == v && !v.playing {
		s.recoverViewer(v)
	}
}

// publish encodes once per picture. No network writes or blocking producers run under this lock.
func (s *Session) publish(src *Source, f Frame) {
	start := time.Now()
	data := f.Encode()
	if len(data) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.source != src {
		return
	}
	cfg := s.manager.cfg
	maxBytes := max(1, cfg.Int("VIDEO_QUEUE_MAX_BYTES", 8<<20))
	limit := min(2048, max(1, cfg.Int("VIDEO_QUEUE_MAXSIZE", 24)))
	soft := cfg.Int("VIDEO_QUEUE_SOFT_LIMIT", 8)
	if f.Legacy && f.Config {
		_, size := marker(data)
		if size < len(data) && data[size]&31 == 7 {
			s.legacySPS = data
		} else {
			s.legacyPPS = data
		}
	}
	if !f.Legacy && !f.Key && s.lastKey == 0 {
		s.discarded++
		return
	}
	if f.Key {
		s.signalStartup()
		if s.lastKey != 0 && f.Reset {
			s.resyncs++
		}
		s.lastKey = start.Unix()
		s.cache = nil
		s.cached = 0
		if f.Legacy && s.legacySPS != nil && s.legacyPPS != nil {
			s.cache = [][]byte{s.legacySPS, s.legacyPPS}
			s.cached = len(s.legacySPS) + len(s.legacyPPS)
		}
	}
	if f.Key || len(s.cache) > 0 {
		if len(s.cache) < limit && s.cached+len(data) <= maxBytes {
			s.cache = append(s.cache, data)
			s.cached += len(data)
			// Request once while frames are still flowing. A static encoder may
			// never process a request sent after the join cache has overflowed.
			if !f.Key && !f.Legacy && len(s.cache) == limit*3/4 {
				src.RequestSyncFrame()
			}
		} else {
			s.cache = nil
			s.cached = 0
		}
	}
	for _, v := range s.viewers {
		if v.playing {
			continue
		}
		if f.Key && (v.waiting || f.Reset || len(v.Frames) >= min(limit, cap(v.Frames)) || soft > 0 && len(v.Frames) >= soft) {
			s.prime(v)
			continue
		}
		if v.waiting {
			continue
		}
		if len(v.Frames) >= min(limit, cap(v.Frames)) || soft > 0 && len(v.Frames) >= soft || v.queued.Load()+int64(len(data)) > int64(maxBytes) {
			v.drops.Add(1)
			if f.Key {
				s.prime(v)
			} else {
				s.recoverViewer(v)
			}
			continue
		}
		v.queued.Add(int64(len(data)))
		v.Frames <- data
	}
	s.peak = max(s.peak, s.cached)
	s.total += uint64(len(f.Data))
	f.Data = nil
	s.last = f
	if len(s.frames) >= 1024 {
		s.frames = s.frames[1:]
	}
	s.frames = append(s.frames, stamp{start, time.Since(start), f.PTS, f.Seq})
}

// sourceLag measures recent growth in upstream delay, never absolute time across two clocks.
func (s *Session) sourceLag(now time.Time) (time.Duration, bool) {
	n := len(s.frames)
	if n < 3 {
		return 0, false
	}
	last := s.frames[n-1]
	if now.Sub(last.at) >= time.Second {
		return 0, false
	}
	i := n - 1
	for i > 0 {
		a, b := s.frames[i-1], s.frames[i]
		if a.pts == 0 || b.pts <= a.pts || b.pts-a.pts > 3000000 || b.at.Sub(a.at) > time.Second || now.Sub(a.at) > 3*time.Second {
			break
		}
		i--
	}
	first := s.frames[i]
	span := last.at.Sub(first.at)
	return max(0, span-time.Duration(last.pts-first.pts)*time.Microsecond), n-i >= 3 && span >= 500*time.Millisecond
}

// Cadence pairs the largest arrival gap with the PTS difference of that exact frame pair.
func (s *Session) Cadence(now time.Time, windowMS int) M {
	s.mu.Lock()
	defer s.mu.Unlock()
	from := now.Add(-time.Duration(min(3000, max(100, windowMS))) * time.Millisecond)
	ms := func(t time.Duration) float64 { return math.Round(float64(t)/1e5) / 10 }
	var last stamp
	var gap, work time.Duration
	count := 0
	result := M{}
	for _, v := range s.frames {
		if v.at.Before(from) || v.at.After(now) {
			continue
		}
		if count == 1 || count > 1 && v.at.Sub(last.at) > gap {
			gap = v.at.Sub(last.at)
			result["gatewayGapMs"] = ms(gap)
			result["gatewayGapAgeMs"] = ms(now.Sub(v.at))
			result["gatewaySeq"] = v.seq
			delete(result, "sourcePtsGapMs")
			if v.pts > last.pts && v.pts-last.pts <= 3000000 {
				result["sourcePtsGapMs"] = ms(time.Duration(v.pts-last.pts) * time.Microsecond)
			}
		}
		work = max(work, v.work)
		last = v
		count++
	}
	result["gatewayFrames"] = count
	if lag, ok := s.sourceLag(now); ok {
		result["sourceLagMs"] = lag.Milliseconds()
	}
	if s.source != nil {
		result["targetKbps"] = s.source.target() / 1000
	}
	if t := s.traffic; t.windows > 0 {
		result["encodedKbps"] = t.encoded[0] / 1000
		if t.egress[0] >= 0 {
			result["egressKbps"] = t.egress[0] / 1000
		}
	}
	if count > 0 {
		result["gatewayAgeMs"] = ms(now.Sub(last.at))
		result["gatewayWorkMs"] = ms(work)
	}
	return result
}

// target returns the last successful bitrate command or the fixed startup bitrate.
func (src *Source) target() int {
	if src.rate != nil {
		return src.rate.target
	}
	return src.Options.Bitrate
}

// Snapshot exposes only session statistics and no private device endpoint.
func (s *Session) Snapshot(public string) M {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purge(time.Now())
	count := len(s.viewers)
	var drops uint64
	var queued int64
	for _, v := range s.viewers {
		drops += v.Drops()
		queued += v.queued.Load()
	}
	actual := s.options
	if s.source != nil {
		actual = s.source.Options
		actual.Bitrate = s.source.target()
	}
	health := "stopped"
	if s.source != nil {
		health = "starting"
		if s.lastKey != 0 {
			health = "healthy"
		} else if s.firstFrame != nil && !time.Now().Before(s.warmUntil) {
			health = "warming"
		}
	}
	result := M{"device_id": public, "running": s.source != nil, "clients": count, "viewer_count": count, "pending_viewers": len(s.pending), "client_drops": drops, "client_queue_bytes": queued,
		"stream_mode": s.options.Mode, "stream_health": health, "last_error": s.lastError, "parse_failures": s.parseFailures, "discarded_frames": s.discarded, "resync_count": s.resyncs, "video": actual, "video_options": actual, "frame_sequence": s.last.Seq, "config_generation": s.last.Generation,
		"last_keyframe_at": s.lastKey, "cache_peak_bytes": s.peak, "published_frame_count": s.last.Seq, "stream_started_at": s.started.Unix(), "epoch": s.epoch, "width": s.last.Width, "height": s.last.Height}
	if t := s.traffic; t.windows > 0 {
		result["encoded_bps"] = t.encoded[0]
		if t.egress[0] >= 0 {
			result["egress_bps"] = t.egress[0]
		}
	}
	if s.source != nil {
		result["video_source"] = "scrcpy"
		if actual.FrameBus {
			result["video_source"] = "framebus"
		}
	}
	return result
}
