package rtc

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

type upstreamError string

const (
	ErrUpstreamVideo   upstreamError = "upstream_video"
	errUpstreamICE     upstreamError = "upstream_ice"
	errUpstreamTimeout upstreamError = "upstream_ice_timeout"
)

// Error identifies the failed upstream stage without exposing transport details.
func (e upstreamError) Error() string { return string(e) }

// FallbackReason only returns stable diagnostics understood by the browser.
func FallbackReason(err error) string {
	if code, ok := err.(upstreamError); ok {
		return string(code)
	}
	return "upstream_prepare"
}

type Hub struct {
	mu     sync.Mutex
	active *pipe
}
type Stream struct {
	hub         *Hub
	cfg         *config.Config
	pipe, agent *pipe
	id          string
	Video       net.Conn
	Sync        chan struct{}
	sent        uint64
	reported    time.Time
	once        sync.Once
}

// Sent distinguishes an idle stream from an older bridge without traffic reports.
func (s *Stream) Sent() (uint64, bool) {
	if s.pipe == nil {
		return 0, false
	}
	s.pipe.mu.Lock()
	defer s.pipe.mu.Unlock()
	return s.sent, time.Since(s.reported) < 2500*time.Millisecond
}

// Enabled prefers WebRTC unless the deployment or the selected device opts out.
func Enabled(c *config.Config, target string) bool {
	allow := c.String("SG_RTC_TARGET", "")
	return target != "" && target != "*" && (allow == "" || allow == target) && !c.Bool("SCRCPYGATE_WS_ONLY", false) && c.Bool("SG_RTC_ENABLED", true) && c.Bool("webrtc", true)
}

// bridgePath matches the native executable in each release package.
func bridgePath(c *config.Config, root string) string {
	name := "sg-bridge"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return c.String("SG_RTC_BRIDGE", filepath.Join(root, "bin", name))
}

// Installed provides the device picker hint without trying to launch either helper.
func Installed(c *config.Config, root string) bool {
	present := func(name string) bool { info, e := os.Stat(name); return e == nil && info.Mode().IsRegular() }
	a := c.String("SG_RTC_AGENT", filepath.Join(root, "bin", "sg-android"))
	return present(bridgePath(c, root)) && (present(a) || present(c.String("SG_RTC_AGENT_AMD64", a+"-amd64")))
}

// attach serializes first startup with last shutdown, avoiding two bindings to one UDP port.
func (h *Hub) attach(ctx context.Context, c *config.Config, host string) (*pipe, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.active != nil {
		select {
		case <-h.active.done:
			h.active = nil
		default:
		}
	}
	if h.active == nil {
		p, e := launch(host, "gateway")
		if e != nil {
			return nil, e
		}
		listening, e := p.wait(ctx, p.events, "listening", 5*time.Second)
		if e != nil || listening.Port != c.Int("SG_RTC_UDP_PORT", 5001) {
			p.stop()
			return nil, unavailable
		}
		h.active = p
	}
	h.active.users++
	return h.active, nil
}

// open authenticates a loopback mirror so the ordinary WebSocket viewer can keep playing during ICE.
func (h *Hub) open(ctx context.Context, c *config.Config, host string) (*Stream, string, error) {
	p, e := h.attach(ctx, c, host)
	if e != nil {
		return nil, "", e
	}
	s := &Stream{hub: h, cfg: c, pipe: p, id: storage.Token(16), Sync: make(chan struct{}, 1)}
	p.mu.Lock()
	p.streams[s.id] = s
	p.mu.Unlock()
	ok := false
	defer func() {
		if !ok {
			s.Close()
		}
	}()
	token := storage.Token(32)
	ready, e := p.request(ctx, Message{"type": "start", "stream": s.id, "token": token, "lan": c.String("SG_RTC_LAN_IP", "")}, "ready", 10*time.Second)
	if e != nil || ready.SDP == "" || ready.Port <= 0 || ready.Port > 65535 {
		return nil, "", unavailable
	}
	s.Video, e = (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "tcp", "127.0.0.1:"+strconv.Itoa(ready.Port))
	if e != nil {
		return nil, "", e
	}
	s.Video.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if _, e = io.WriteString(s.Video, token+"\n"); e != nil {
		return nil, "", e
	}
	ok = true
	return s, ready.SDP, nil
}

// Close releases just one capture, draining the shared gateway after the last reference.
func (s *Stream) Close() {
	s.once.Do(func() {
		if s.Video != nil {
			s.Video.Close()
		}
		if s.agent != nil {
			s.agent.stop()
		}
		p := s.pipe
		p.mu.Lock()
		delete(p.streams, s.id)
		p.mu.Unlock()
		p.send(Message{"type": "stop", "stream": s.id})
		h := s.hub
		h.mu.Lock()
		defer h.mu.Unlock()
		p.users--
		if p.users == 0 {
			if h.active == p {
				h.active = nil
			}
			p.stop()
		}
	})
}

// offer completes the upstream ICE connection before scrcpy may open its socket.
func (s *Stream) offer(ctx context.Context, agent *pipe, sdp string) error {
	if e := agent.send(Message{"type": "offer", "sdp": sdp, "trace": s.cfg.Bool("SG_RTC_TRACE_GAPS", false)}); e != nil {
		return e
	}
	answer, e := agent.wait(ctx, agent.events, "answer", 5*time.Second)
	if e != nil || answer.SDP == "" {
		return unavailable
	}
	if e = s.pipe.send(Message{"type": "upstream_answer", "stream": s.id, "sdp": answer.SDP}); e != nil {
		return e
	}
	_, e = agent.wait(ctx, agent.events, "ice", 4*time.Second)
	if e == context.DeadlineExceeded {
		return errUpstreamTimeout
	}
	if e != nil {
		return errUpstreamICE
	}
	return nil
}

// shellQuote wraps one argument for the Android shell command parser.
func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

// Prepare installs only the helper for the device ABI, then launches the native agent over an ADB pipe.
func (h *Hub) Prepare(ctx context.Context, c *config.Config, root string, adb device.ADB, target, scid string) (*Stream, error) {
	if adb.Exec == nil {
		return nil, unavailable
	}
	host := bridgePath(c, root)
	abi, e := adb.Command(ctx, target, 3*time.Second, "shell", "getprop", "ro.product.cpu.abi")
	if e != nil {
		return nil, e
	}
	agent := c.String("SG_RTC_AGENT", filepath.Join(root, "bin", "sg-android"))
	switch strings.TrimSpace(abi) {
	case "arm64-v8a":
	case "x86_64":
		agent = c.String("SG_RTC_AGENT_AMD64", agent+"-amd64")
	default:
		return nil, unavailable
	}
	remote := "/data/local/tmp/sg-rtc-" + scid
	if _, e = adb.Command(ctx, target, 20*time.Second, "push", agent, remote); e != nil {
		return nil, e
	}
	if _, e = adb.Command(ctx, target, 5*time.Second, "shell", "chmod", "700", remote); e != nil {
		return nil, e
	}
	s, sdp, e := h.open(ctx, c, host)
	if e != nil {
		return nil, e
	}
	command := shellQuote(remote) + " " + shellQuote("device") + " " + shellQuote(scid) + " 2>/dev/null"
	var agentStream io.ReadWriteCloser
	agentStream, e = adb.Exec(ctx, target, command)
	if e == nil {
		s.agent = launchStream(agentStream)
		e = s.offer(ctx, s.agent, sdp)
	} else if agentStream != nil {
		_ = agentStream.Close()
	}
	if e != nil {
		s.Close()
		return nil, e
	}
	return s, nil
}

// Connected means the helper has consumed the scrcpy dummy byte and ADB can attach control.
func (s *Stream) Connected(ctx context.Context) error {
	_, e := s.agent.wait(ctx, s.agent.events, "connected", 10*time.Second)
	return e
}

// Answer pairs a viewer and request ID across simultaneous negotiations.
func (s *Stream) Answer(ctx context.Context, peer, offer string, restart bool) (string, error) {
	if len(offer) == 0 || len(offer) > 128<<10 {
		return "", unavailable
	}
	m := Message{"type": "offer", "stream": s.id, "peer": peer, "sdp": offer}
	if restart {
		m["type"] = "restart"
	}
	m["lan"] = s.cfg.String("SG_RTC_LAN_IP", "")
	m["public"] = s.cfg.String("SG_RTC_PUBLIC_HOST", "")
	m["public_port"] = s.cfg.Int("SG_RTC_PUBLIC_PORT", s.cfg.Int("SG_RTC_UDP_PORT", 5001))
	v, e := s.pipe.request(ctx, m, "answer", 3*time.Second)
	if e != nil || v.Peer != peer || v.SDP == "" {
		return "", unavailable
	}
	return v.SDP, nil
}

// Detach removes one viewer while other peers keep receiving the shared encoder.
func (s *Stream) Detach(peer string) {
	s.pipe.send(Message{"type": "close", "stream": s.id, "peer": peer})
}
