package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"time"
)

type peerResult struct {
	browser, server M
	answer          string
	restart         bool
	reason          string
}
type peer struct {
	stream                                                  *rtc.Stream
	epoch                                                   uint64
	cancel                                                  context.CancelFunc
	offered, answered, restarted, playing, relay, connected bool
	refresh                                                 time.Time
	server                                                  M
	pending                                                 <-chan peerResult
}

// bind advertises an available live helper only for an opted-in single-device viewer.
func (p *peer) bind(session *mirror.Session, requested bool, hello M) {
	stream, epoch, reason := session.Bridge()
	if stream != nil {
		hello["video_upstream"] = "webrtc-helper"
	}
	if !requested {
		return
	}
	p.epoch = epoch
	if stream == nil {
		if reason != "" {
			hello["rtc_fallback_reason"] = reason
		}
		return
	}
	p.stream = stream
	hello["rtc"] = true
	hello["rtc_epoch"] = epoch
}

// release cancels work for exactly this socket before resuming the cached H.264 chain.
func (p *peer) release(session *mirror.Session, v *mirror.Viewer) {
	if p.stream == nil {
		return
	}
	if p.cancel != nil {
		p.cancel()
	}
	if p.offered {
		p.stream.Detach(v.ID)
	}
	if p.playing {
		session.Playing(v, p.stream, false)
	}
	*p = peer{epoch: p.epoch}
}

// update advertises a new capture once, even if the preceding capture fell back to WebSocket.
func (p *peer) update(session *mirror.Session, v *mirror.Viewer, send func(M) error) error {
	_, epoch, _ := session.Bridge()
	if p.epoch == epoch {
		return nil
	}
	if p.stream != nil {
		p.release(session, v)
		if err := send(M{"type": "rtc_fallback", "rtc_epoch": p.epoch}); err != nil {
			return err
		}
	}
	ready := M{"type": "rtc_ready"}
	p.bind(session, true, ready)
	if p.stream != nil {
		return send(ready)
	}
	if ready["rtc_fallback_reason"] != nil {
		ready["type"] = "rtc_upstream_fallback"
		return send(ready)
	}
	return nil
}

// current rejects old SDP and late TURN replies after a quality restart.
func (p *peer) current(session *mirror.Session) bool {
	stream, epoch, _ := session.Bridge()
	return p.stream != nil && p.stream == stream && p.epoch == epoch
}

// finish sends only browser credentials, never the server half of a TURN pair.
func (p *peer) finish(r peerResult, session *mirror.Session, v *mirror.Viewer) M {
	if p.cancel != nil {
		p.cancel()
		p.cancel = nil
	}
	p.pending = nil
	if !p.current(session) {
		return nil
	}
	if r.reason != "" {
		msg := M{"type": "rtc_fallback", "rtc_epoch": p.epoch, "reason": r.reason}
		p.release(session, v)
		return msg
	}
	if r.browser != nil {
		p.server = r.server
		return M{"type": "rtc_turn", "rtc_epoch": p.epoch, "iceServers": []M{r.browser}}
	}
	p.answered = true
	return M{"type": "rtc_answer", "rtc_epoch": p.epoch, "sdp": r.answer, "restart": r.restart}
}

// signal keeps ICE and external credential latency off the fallback video writer.
func (s *Server) signal(parent context.Context, p *peer, session *mirror.Session, v *mirror.Viewer, u *request, m mediaMessage) M {
	if !p.current(session) || p.epoch != m.Epoch {
		return nil
	}
	switch m.Type {
	case "rtc_fallback":
		p.release(session, v)
	case "rtc_connected", "rtc_refresh":
		if !p.answered || m.Type == "rtc_connected" && p.connected || m.Type == "rtc_refresh" && (!p.playing || time.Now().Before(p.refresh)) {
			return nil
		}
		p.connected = true
		p.refresh = time.Now().Add(2 * time.Second)
		select {
		case p.stream.Sync <- struct{}{}:
		default:
		}
	case "rtc_playing":
		if p.answered && !p.playing {
			p.playing = true
			session.Playing(v, p.stream, true)
		}
	case "rtc_turn", "rtc_offer":
		if p.pending != nil {
			return nil
		}
		if m.Type == "rtc_turn" {
			if p.offered || p.relay {
				return nil
			}
			p.relay = true
			if !rtc.TurnEnabled(s.cfg, u.ip) {
				return p.finish(peerResult{reason: "turn_unavailable"}, session, v)
			}
		} else {
			if m.Restart {
				if !p.playing || p.restarted || p.relay {
					return nil
				}
				p.restarted = true
			} else if p.offered || p.relay && p.server == nil {
				return nil
			}
			p.offered = true
		}
		result := make(chan peerResult, 1)
		ctx, cancel := context.WithCancel(parent)
		p.cancel = cancel
		p.pending = result
		stream, turn := p.stream, p.server
		p.server = nil
		go func() {
			var r peerResult
			var e error
			if m.Type == "rtc_turn" {
				r.browser, r.server, e = rtc.Allocate(ctx, s.cfg, u.ip)
				if e != nil {
					r.reason = "turn_credentials"
				}
			} else if turn != nil && !rtc.RelayOnly(m.SDP) {
				r.reason = "turn_browser_relay"
			} else {
				r.answer, e = stream.Answer(ctx, v.ID, m.SDP, m.Restart, turn)
				r.restart = m.Restart
				if e != nil {
					r.reason = "unavailable"
				}
				if turn != nil && !rtc.RelayOnly(r.answer) {
					r.reason = "turn_gateway_relay"
				}
			}
			result <- r
		}()
	}
	return nil
}
