package main

import (
	"context"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
)

type viewer struct {
	pc        *webrtc.PeerConnection
	ice       *webrtc.ICETransport
	cancel    context.CancelFunc
	box       *mailbox
	live      bool // guarded by hub.mu
	restarted bool // guarded by hub.mu
}
type hub struct {
	mux          ice.UDPMux
	mu           sync.Mutex
	viewers      map[string]*viewer
	retiredBytes uint64
	config       configState
	mirror       *mailbox
	syncNeeded   chan struct{}
	pictures     []*frame // One contiguous decode chain shared by new viewers.
	pictureBytes int
	lastPicture  time.Time
}

// Signal the stream owner outside the media and RTCP read paths.
func (h *hub) requestKey() {
	select {
	case h.syncNeeded <- struct{}{}:
	default:
	}
}

func (h *hub) close(id string) { h.release(id, nil) }
func (h *hub) release(id string, expected *viewer) {
	h.mu.Lock()
	v := h.viewers[id]
	if expected != nil && expected != v {
		h.mu.Unlock()
		return
	}
	delete(h.viewers, id)
	if v != nil {
		h.retiredBytes += v.ice.Stats().BytesSent
	}
	h.mu.Unlock()
	if v != nil {
		v.cancel()
		_ = v.pc.Close()
	}
}

// sent counts viewer ICE writes, including retransmissions, without the device or loopback mirror.
func (h *hub) sent() uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	bytes := h.retiredBytes
	for _, v := range h.viewers {
		bytes += v.ice.Stats().BytesSent
	}
	return bytes
}

// discardPictures invalidates the entire chain on upstream loss, including the previous IDR.
func (h *hub) discardPictures() {
	h.mu.Lock()
	h.pictures = nil
	h.mu.Unlock()
}

// publish retains only references to complete pictures, at most 120 frames and 8 MiB per capture.
func (h *hub) publish(f *frame) {
	h.mu.Lock()
	if f.Key {
		select {
		case <-h.syncNeeded:
		default:
		}
		h.config.prepare(f.Data)
		clear(h.pictures)
		h.pictures = h.pictures[:0]
		h.pictureBytes = 0
	}
	if f.Key || len(h.pictures) != 0 {
		h.pictureBytes += len(f.Data)
		if len(h.pictures) >= 120 || h.pictureBytes > maxFrame {
			h.pictures = nil
		} else {
			h.pictures = append(h.pictures, f)
			h.lastPicture = time.Now()
		}
	}
	for _, v := range h.viewers {
		if v.live {
			v.box.put(f)
		}
	}
	h.mu.Unlock()
	h.mirror.put(f)
}

// Activate only after DTLS is ready. A single cached IDR is already the current picture.
func (h *hub) activate(id string, v *viewer) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.viewers[id] != v || v.live {
		return false
	}
	v.live = true
	if len(h.pictures) == 1 {
		v.box.put(h.pictures[0])
	}
	return true
}

// stillStart hands the writer a complete static screen and queues subsequent live frames atomically.
func (h *hub) stillStart(id string, v *viewer) []*frame {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.viewers[id] != v || !v.live || len(h.pictures) < 2 || time.Since(h.lastPicture) < 250*time.Millisecond {
		return nil
	}
	v.box.mu.Lock()
	defer v.box.mu.Unlock()
	if !v.box.waiting || len(v.box.queue) != 0 {
		return nil
	}
	v.box.waiting = false
	return slices.Clone(h.pictures)
}

func (h *hub) offer(ctx context.Context, m message) {
	if m.Peer == "" || len(m.Peer) > 64 || len(m.SDP) > 128*1024 {
		emit(message{Type: "error", ID: m.ID, Error: "invalid offer"})
		return
	}
	h.close(m.Peer)
	pc, err := peer(false, h.mux)
	if err != nil {
		emit(message{Type: "error", ID: m.ID, Error: "could not create peer"})
		return
	}
	vctx, cancel := context.WithCancel(ctx)
	v := &viewer{pc: pc, ice: pc.SCTP().Transport().ICETransport(), cancel: cancel, box: newMailbox()}
	h.mu.Lock()
	capability := h.config.capability()
	v.box.onLoss = h.requestKey
	h.viewers[m.Peer] = v
	h.mu.Unlock()
	go h.answer(vctx, m, v, capability)
}
func (h *hub) answer(vctx context.Context, m message, v *viewer, capability webrtc.RTPCodecCapability) {
	pc, cancel := v.pc, v.cancel
	ok := false
	defer func() {
		if !ok {
			h.release(m.Peer, v)
		}
	}()
	track, err := webrtc.NewTrackLocalStaticRTP(capability, "video", "scrcpygate")
	if err == nil {
		var sender *webrtc.RTPSender
		sender, err = pc.AddTrack(track)
		if err == nil {
			go func() {
				for {
					feedback, _, e := sender.ReadRTCP()
					if e != nil {
						return
					}
					for _, packet := range feedback {
						switch packet.(type) {
						case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
							// Gate only this viewer and coalesce a sync hint for its capture.
							v.box.needKey()
						}
					}
				}
			}()
		}
	}
	connected := make(chan struct{}, 1)
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		if s == webrtc.PeerConnectionStateConnected {
			select {
			case connected <- struct{}{}:
			default:
			}
		}
		if s == webrtc.PeerConnectionStateFailed {
			cancel()
		}
	})
	var sdp string
	if err == nil {
		sdp, err = h.viewerAnswer(vctx, pc, m)
	}
	if err != nil {
		emit(message{Type: "error", ID: m.ID, Error: "WebRTC negotiation failed"})
		return
	}
	go func() {
		defer h.release(m.Peer, v)
		select {
		case <-connected:
		case <-vctx.Done():
			return
		case <-time.After(15 * time.Second):
			return
		}
		if !h.activate(m.Peer, v) {
			return
		}
		var writer packetWriter
		var clock directClock
		// Compress only the startup timestamps so the live track does not inherit the idle gap.
		send := func(f *frame, timestamp uint32) bool {
			if vctx.Err() != nil {
				return false
			}
			local := *f
			local.Timestamp = clock.stamp(timestamp, time.Now())
			return writer.write(track, &local, 4*time.Millisecond) == nil
		}
		startup := time.After(350 * time.Millisecond)
		for {
			select {
			case f := <-v.box.queue:
				startup = nil
				if !send(f, f.Timestamp) {
					return
				}
			case <-startup:
				chain := h.stillStart(m.Peer, v)
				if len(chain) == 0 {
					startup = time.After(350 * time.Millisecond)
					continue
				}
				startup = nil
				last := chain[len(chain)-1].Timestamp
				for i, f := range chain {
					if !send(f, last-uint32(len(chain)-1-i)*90) {
						return
					}
				}
			case <-vctx.Done():
				return
			}
		}
	}()
	emit(message{Type: "answer", ID: m.ID, Peer: m.Peer, SDP: sdp})
	ok = true
}

// viewerAnswer applies the same bounded negotiation to offers and restarts.
func (h *hub) viewerAnswer(ctx context.Context, pc *webrtc.PeerConnection, m message) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: m.SDP}); err != nil {
		return "", err
	}
	sdp, err := description(ctx, pc, false)
	if err == nil {
		sdp = advertise(ctx, sdp, m, h.mux)
	}
	return sdp, err
}

// An ICE restart retains the track, RTP sequence, clock and DTLS association.
func (h *hub) restart(ctx context.Context, m message) {
	h.mu.Lock()
	v := h.viewers[m.Peer]
	if v == nil || !v.live || v.restarted || len(m.SDP) > 128*1024 {
		h.mu.Unlock()
		emit(message{Type: "error", ID: m.ID, Error: "ICE restart unavailable"})
		return
	}
	v.restarted = true
	h.mu.Unlock()
	go func() {
		sdp, err := h.viewerAnswer(ctx, v.pc, m)
		if err != nil {
			emit(message{Type: "error", ID: m.ID, Error: "ICE restart failed"})
			return
		}
		emit(message{Type: "answer", ID: m.ID, Peer: m.Peer, SDP: sdp})
	}()
}

func mirrorStream(ctx context.Context, ln net.Listener, token string, box *mailbox) {
	defer ln.Close()
	go func() { <-ctx.Done(); _ = ln.Close() }()
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		line := make([]byte, len(token)+1)
		_, err = io.ReadFull(conn, line)
		if err != nil || subtle.ConstantTimeCompare(line, []byte(token+"\n")) != 1 {
			_ = conn.Close()
			continue
		}
		_ = conn.SetReadDeadline(time.Time{})
		defer conn.Close()
		go func() { <-ctx.Done(); _ = conn.Close() }()
		for {
			select {
			case f := <-box.queue:
				var header [12]byte
				pts := uint64(f.Timestamp) * 100 / 9
				if f.Key {
					pts |= 1 << 61
				}
				binary.BigEndian.PutUint64(header[:8], pts)
				binary.BigEndian.PutUint32(header[8:], uint32(len(f.Data)))
				_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
				if _, err = conn.Write(header[:]); err != nil {
					return
				}
				if _, err = conn.Write(f.Data); err != nil {
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}
}

func runBridge(ctx context.Context, cancel context.CancelFunc, mux ice.UDPMux, start message, in <-chan message) error {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	h := &hub{viewers: map[string]*viewer{}, mirror: newMailbox(), mux: mux, syncNeeded: make(chan struct{}, 1)}
	h.mirror.onLoss = h.requestKey
	go func() { mirrorStream(ctx, ln, start.Token, h.mirror); cancel() }()
	defer func() {
		_ = ln.Close()
		h.mu.Lock()
		ids := make([]string, 0, len(h.viewers))
		for id := range h.viewers {
			ids = append(ids, id)
		}
		h.mu.Unlock()
		for _, id := range ids {
			h.close(id)
		}
	}()
	pc, err := peer(true, mux)
	if err != nil {
		return err
	}
	defer pc.Close()
	pc.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if !strings.EqualFold(tr.Codec().MimeType, webrtc.MimeTypeH264) {
			cancel()
			return
		}
		var a assembler
		var gaps gapMeter
		trace := os.Getenv("SG_RTC_TRACE_GAPS") == "1"
		for {
			p, _, e := tr.ReadRTP()
			if e != nil {
				cancel()
				return
			}
			wasActive, holes := a.config.active, a.Loss
			f := a.push(p)
			if (a.Loss != holes || (wasActive && !a.config.active)) && (f == nil || !f.Key) {
				h.discardPictures()
				h.requestKey()
			}
			if f != nil {
				var now time.Time
				if trace {
					now = time.Now()
				}
				h.publish(f)
				if trace {
					gaps.observe("hub", f.Timestamp, now, time.Since(now), a.Loss)
				}
			}
		}
	})
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		if s == webrtc.PeerConnectionStateFailed {
			cancel()
		}
	})
	if _, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		return err
	}
	sdp, err := description(ctx, pc, true)
	if err != nil {
		return err
	}
	// The device uses the LAN route even when public viewers reach us via DNAT.
	sdp = advertise(ctx, sdp, message{LAN: start.LAN}, mux)
	emit(message{Type: "ready", ID: start.ID, SDP: sdp, Port: ln.Addr().(*net.TCPAddr).Port})
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			emit(message{Type: "egress", Stream: start.Stream, Sent: h.sent()})
		case <-h.syncNeeded:
			emit(message{Type: "sync", Stream: start.Stream})
		case m, ok := <-in:
			if !ok {
				return nil
			}
			switch m.Type {
			case "upstream_answer":
				if len(m.SDP) > 128*1024 {
					return errors.New("upstream answer too large")
				}
				if err = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: m.SDP}); err != nil {
					return err
				}
			case "offer":
				h.offer(ctx, m)
			case "restart":
				h.restart(ctx, m)
			case "close":
				h.close(m.Peer)
			}
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
