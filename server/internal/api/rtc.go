package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"time"
)

type peerResult struct {
	answer  string
	restart bool
	reason  string
}
type peer struct {
	stream                                           *rtc.Stream
	epoch                                            uint64
	cancel                                           context.CancelFunc
	offered, answered, restarted, playing, connected bool
	refresh                                          time.Time
	pending                                          <-chan peerResult
}

// bind advertises an available live helper only for an opted-in single-device viewer.
func (p *peer) bind(session *mirror.Session, requested bool, hello M) {
	stream, epoch, reason := session.Bridge()
	if reason == "framebus" {
		delete(hello, "rtc_fallback_reason")
		hello["video_upstream"] = "framebus"
		hello["control_upstream"] = "framebus"
		p.epoch = epoch
		return
	}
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

// current rejects stale SDP replies after a quality restart.
func (p *peer) current(session *mirror.Session) bool {
	stream, epoch, _ := session.Bridge()
	return p.stream != nil && p.stream == stream && p.epoch == epoch
}

// finish sends the answer only while the same capture is live.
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
	p.answered = true
	return M{"type": "rtc_answer", "rtc_epoch": p.epoch, "sdp": r.answer, "restart": r.restart}
}

// signal negotiates ICE without blocking the fallback video writer.
func (p *peer) signal(parent context.Context, session *mirror.Session, v *mirror.Viewer, m mediaMessage) {
	if !p.current(session) || p.epoch != m.Epoch {
		return
	}
	switch m.Type {
	case "rtc_fallback":
		p.release(session, v)
	case "rtc_connected", "rtc_refresh":
		if !p.answered || m.Type == "rtc_connected" && p.connected || m.Type == "rtc_refresh" && (!p.playing || time.Now().Before(p.refresh)) {
			return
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
	case "rtc_offer":
		if p.pending != nil {
			return
		}
		if m.Restart {
			if !p.playing || p.restarted {
				return
			}
			p.restarted = true
		} else if p.offered {
			return
		}
		p.offered = true
		result := make(chan peerResult, 1)
		ctx, cancel := context.WithCancel(parent)
		p.cancel = cancel
		p.pending = result
		stream := p.stream
		go func() {
			answer, err := stream.Answer(ctx, v.ID, m.SDP, m.Restart)
			r := peerResult{answer: answer, restart: m.Restart}
			if err != nil {
				r.reason = "unavailable"
			}
			result <- r
		}()
	}
}
