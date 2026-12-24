package api

import (
	"context"
	"encoding/base64"
	"encoding/json/v2"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/mirror"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"net/http"
	"strings"
	"time"
)

type mediaMessage struct {
	Epoch    uint64         `json:"rtc_epoch"`
	SDP      string         `json:"sdp"`
	Restart  bool           `json:"restart"`
	Type     string         `json:"type"`
	ID       string         `json:"id"`
	Mode     string         `json:"mode"`
	Data     string         `json:"data"`
	Force    bool           `json:"force"`
	OnlyFree bool           `json:"only_if_free"`
	Token    any            `json:"token"`
	Media    map[string]int `json:"media"`
	Window   int            `json:"windowMs"`
}
type incoming struct {
	kind websocket.MessageType
	body []byte
}

// sessionValid rechecks the account, login lifetime and password-change flag for long-lived requests.
func (s *Server) sessionValid(u *request) bool {
	session, e := s.guard.SessionHash(u.Hash)
	return e == nil && session.Name == u.Name && session.Role == u.Role && session.Active() && !session.MustChange
}

// readMedia keeps the writer responsive to revocation and upstream shutdown while a browser is idle.
func readMedia(ctx context.Context, c *websocket.Conn, ch chan<- incoming) {
	defer close(ch)
	for {
		kind, data, e := c.Read(ctx)
		if e != nil {
			return
		}
		select {
		case ch <- incoming{kind, data}:
		case <-ctx.Done():
			return
		}
	}
}

// mediaSocket serializes notices with frames on one writer per browser.
func (s *Server) mediaSocket(w http.ResponseWriter, r *http.Request) {
	control := strings.HasSuffix(r.URL.Path, "/control")
	d, ok := s.mediaDevice(w, r, control)
	if !ok {
		return
	}
	u := current(r)
	pub := s.db.PublicID(d.ID)
	c, e := acceptSocket(w, r)
	if e != nil {
		return
	}
	defer c.CloseNow()
	if control {
		c.SetReadLimit(16384)
	} else {
		c.SetReadLimit(192 << 10)
	}
	p := &page{user: u.Name, hash: u.Hash, device: d.ID, control: control, notices: make(chan M, 16), revoked: make(chan struct{})}
	if !s.live.register(p) {
		return
	}
	defer s.live.unregister(p)
	valid := func() bool { return s.sessionValid(u) && s.canDevice(u.Name, d.ID, control) }
	if !valid() {
		c.Close(4403, "access revoked")
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	timeout := time.Duration(max(1, s.cfg.Int("VIDEO_SEND_TIMEOUT_SECONDS", 3))) * time.Second
	send := func(msg M) error {
		deadline, done := context.WithTimeout(ctx, timeout)
		defer done()
		return wsjson.Write(deadline, c, msg)
	}
	client := storage.Token(16)
	var v *mirror.Viewer
	var connection peer
	var requested bool
	var frames <-chan []byte
	var stopped <-chan struct{}
	hello := M{"type": "hello", "device_id": pub}
	session := s.mirrors.Session(d.ID)
	if control {
		hello["lock"] = s.lockInfo(d.ID).public(pub)
		defer s.release(d.ID, u.Name, client, false)
	} else {
		if session == nil {
			c.Close(4404, "session not found")
			return
		}
		query := r.URL.Query()
		v, e = session.Join(u.Name, query.Get("viewer_token"), query.Get("view") == "grid")
		if e != nil {
			c.Close(4403, "viewer unavailable")
			return
		}
		defer session.Leave(v)
		client = v.ID
		if !v.Grid {
			s.records.join(p, client, query.Get("browser_id"), u.ip, r.UserAgent())
			defer s.records.leave(client)
		}
		frames = v.Frames
		stopped = v.Done
		snap := s.snapshot(d.ID, session)
		hello["session"] = snap
		hello["video_codec"] = "h264"
		hello["video_upstream"] = "adb-forward"
		requested = !v.Grid && query.Get("rtc") == "1" && s.cfg.Bool("SG_RTC_ENABLED", true) && !s.cfg.Bool("SCRCPYGATE_WS_ONLY", false)
		connection.bind(session, requested, hello)
		defer connection.release(session, v)
		hello["video_transport"] = "raw-v2"
		hello["video_packet_unit"] = "access_unit"
		hello["video_protocol_version"] = 1
		if snap["stream_mode"] == "legacy" {
			hello["video_transport"] = "legacy-annexb"
			hello["video_packet_unit"] = "nal"
			hello["video_protocol_version"] = 0
		}
		q, e := s.loadQuality(u.Name)
		if e != nil {
			return
		}
		hello["policy"] = q.viewerPolicy()
	}
	hello["client_id"] = client
	if send(hello) != nil {
		return
	}
	input := make(chan incoming, 4)
	go readMedia(ctx, c, input)
	recheck := time.Now().Add(5 * time.Second)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var nextPing, nextCadence, nextReset time.Time
	for {
		select {
		case result := <-connection.pending:
			if !valid() {
				c.Close(4403, "access revoked")
				return
			}
			if answer := connection.finish(result, session, v); answer != nil && send(answer) != nil {
				return
			}
		case msg := <-p.notices:
			if !valid() || send(msg) != nil {
				return
			}
		case <-p.revoked:
			c.Close(4403, "access revoked")
			return
		case <-stopped:
			c.Close(4412, "viewer ended")
			return
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			if !now.Before(recheck) {
				if !valid() {
					c.Close(4403, "access revoked")
					return
				}
				recheck = now.Add(5 * time.Second)
			}
			if !control {
				if connection.stream != nil && !connection.current(session) {
					old := connection.epoch
					connection.release(session, v)
					if send(M{"type": "rtc_fallback", "rtc_epoch": old}) != nil {
						return
					}
					ready := M{"type": "rtc_ready"}
					connection.bind(session, requested, ready)
					if connection.stream != nil && send(ready) != nil {
						return
					}
				}
				if token := session.Probe(v, now); token != "" {
					if send(M{"type": "rate_probe", "token": token}) != nil {
						return
					}
					session.Dispatched(v, token, time.Now())
				}
			}
		case data := <-frames:
			v.Consumed(data)
			deadline, done := context.WithTimeout(ctx, timeout)
			e = c.Write(deadline, websocket.MessageBinary, data)
			done()
			if e != nil {
				return
			}
		case in, open := <-input:
			if !open {
				return
			}
			var msg mediaMessage
			if in.kind == websocket.MessageText && json.Unmarshal(in.body, &msg) != nil {
				if send(M{"type": "error", "error": "invalid message"}) != nil {
					return
				}
				continue
			}
			if control {
				if !valid() {
					c.Close(4403, "access revoked")
					return
				}
				reply := s.controlMessage(u, d.ID, client, in, msg, &v)
				if reply != nil && send(reply) != nil {
					return
				}
				continue
			}
			now := time.Now()
			var answer M
			tok, _ := msg.Token.(float64)
			validToken := tok > 0 && tok <= 2147483647 && tok == float64(int32(tok))
			switch msg.Type {
			case "rate_ack":
				token, _ := msg.Token.(string)
				session.Ack(v, token, now, connection.playing, msg.Media)
			case "video_ping":
				if validToken && !connection.playing && !now.Before(nextPing) && len(frames) == 0 {
					nextPing = now.Add(time.Second)
					answer = M{"type": "video_pong", "token": msg.Token}
				}
			case "video_cadence":
				if validToken && !v.Grid && !now.Before(nextCadence) && len(frames) == 0 && msg.Window >= 100 && msg.Window <= 3000 {
					nextCadence = now.Add(time.Second)
					answer = M{"type": "video_cadence", "token": msg.Token, "sample": session.Cadence(now, msg.Window), "epoch": session.Snapshot(pub)["config_generation"]}
				}
			case "player_reset":
				if !now.Before(nextReset) {
					session.Prime(v)
					nextReset = now.Add(time.Second)
				}
			case "rtc_turn", "rtc_offer", "rtc_connected", "rtc_refresh", "rtc_playing", "rtc_fallback":
				if !valid() {
					c.Close(4403, "access revoked")
					return
				}
				answer = s.signal(ctx, &connection, session, v, u, msg)
			case "viewer_end":
				if msg.Mode == "blur" || msg.Mode == "idle" || msg.Mode == "hidden" {
					c.Close(4412, msg.Mode)
					return
				}
			}
			if answer != nil && send(answer) != nil {
				return
			}
		}
	}
}

// controlMessage enforces one validation path for binary and JSON-encoded device input.
func (s *Server) controlMessage(u *request, id, client string, in incoming, m mediaMessage, bound **mirror.Viewer) M {
	if in.kind == websocket.MessageBinary && len(in.body) > 0 {
		return s.lease(id, u.Name, client, "input", false, in.body)
	}
	session := s.mirrors.Session(id)
	switch m.Type {
	case "bind_viewer":
		if session != nil {
			*bound = session.Bind(u.Name, m.ID, client)
		}
		return nil
	case "control_base64":
		b, e := base64.StdEncoding.Strict().DecodeString(m.Data)
		if e == nil && len(b) > 0 {
			return s.lease(id, u.Name, client, "input", false, b)
		}
	case "player_reset":
		if session != nil && *bound != nil {
			session.Prime(*bound)
		}
		return nil
	case "control_keepalive":
		return s.lease(id, u.Name, client, "keepalive", false, nil)
	case "release_control":
		return M{"type": "control_released", "ok": s.release(id, u.Name, client, u.Role == "admin")}
	case "acquire_control", "takeover_control":
		op := "acquire"
		if m.Type == "takeover_control" || m.Force && u.Role == "admin" {
			op = "takeover"
		}
		result := s.lease(id, u.Name, client, op, m.OnlyFree, nil)
		if result["ok"] == true {
			s.announceLock(id)
		}
		if s.events != nil {
			s.events.Write(audit.Event{User: u.Name, Role: u.Role, IP: u.ip, Action: "control_" + op, Route: "/ws/devices/{device_id}/control", Method: "WS", Status: map[bool]int{true: 200, false: 403}[result["ok"] == true]})
		}
		return result
	}
	return M{"type": "error", "error": "invalid control message"}
}
