package mirror

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/framebus"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"io"
	"net"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Options struct {
	Profile  string `json:"profile"`
	Bitrate  int    `json:"video_bit_rate"`
	Size     int    `json:"max_size"`
	FPS      int    `json:"max_fps"`
	Mode     string `json:"scrcpy_stream_mode"`
	Adaptive bool   `json:"adaptive"`
	Auto     bool   `json:"-"`
	FrameBus bool   `json:"-"`
}
type Source struct {
	Video        io.Reader
	Control      net.Conn
	Options      Options
	Close        func()
	writer       sync.Mutex
	touches      map[uint64][32]byte
	input        *frameInput
	rate         *rateState
	RTC          *rtc.Stream
	Fallback     string
	syncRequests chan struct{}
}

// RequestSyncFrame coalesces viewer recovery hints for the shared encoder.
func (s *Source) RequestSyncFrame() bool {
	select {
	case s.syncRequests <- struct{}{}:
	default:
	}
	return s.syncRequests != nil
}

// syncLoop serializes encoder hints and exits with the capture workers.
func (s *Source) syncLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.syncRequests:
			if s.Options.FrameBus {
				if video, ok := s.Video.(net.Conn); ok && video.SetWriteDeadline(time.Now().Add(time.Second)) == nil {
					video.Write([]byte{'K'})
				}
			} else {
				s.Send([]byte{126})
			}
		}
		// Keep one pending hint if a decoder loses another frame during cooldown.
		select {
		case <-ctx.Done():
			return
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// Send keeps control messages and encoder rate commands on whole-message boundaries.
func (s *Source) Send(payload []byte) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	if f := s.input; f != nil {
		if f.closed {
			return unavailable
		}
		// A new Android activity may inherit the listeners but not our
		// connection. Probe an idle direct channel before a new gesture.
		// Never repeat a touch, key, or text whose delivery is uncertain.
		if s.Options.FrameBus && f.conn != nil && !f.held() && time.Since(f.last) >= 75*time.Millisecond &&
			len(payload) >= 2 && (payload[1] == 0 || payload[0] == 1 || payload[0] == 9) {
			if f.request([8]byte{inpKeepAlive}) != nil {
				f.retry = time.Time{}
			}
		}
		if s.Options.FrameBus && len(payload) == 2 && payload[0] == 4 {
			// Back-or-screen-on has no direct equivalent. Send KEYCODE_BACK.
			key := [14]byte{0, payload[1], 0, 0, 0, 4}
			return s.sendKeyLocked(key[:])
		}
		if len(payload) == 14 && payload[0] == 0 {
			return s.sendKeyLocked(payload)
		}
	}
	if len(payload) != 32 || payload[0] != 2 {
		return s.writeLocked(ControlWire(payload))
	}
	if f := s.input; f != nil && (len(f.fingers) > 0 || payload[1] == 0 && s.startFrameInputLocked()) {
		return f.touch(payload)
	}
	if payload[1] == 3 {
		return s.cancelTouchesLocked()
	}
	id := be.Uint64(payload[2:])
	_, down := s.touches[id]
	if payload[1] == 0 {
		// scrcpy 5.1 accepts at most ten simultaneous pointers.
		if down || len(s.touches) >= 10 {
			return unavailable
		}
	} else if !down {
		// A capture restart may leave a drag in progress on the browser.
		return nil
	}
	if err := s.writeLocked(payload); err != nil {
		return err
	}
	if payload[1] == 1 {
		delete(s.touches, id)
	} else {
		if s.touches == nil {
			s.touches = make(map[uint64][32]byte)
		}
		s.touches[id] = [32]byte(payload)
	}
	return nil
}

// writeLocked bounds a whole batch of control messages to one write deadline.
func (s *Source) writeLocked(payload []byte) error {
	if s.Control == nil {
		return unavailable
	}
	if e := s.Control.SetWriteDeadline(time.Now().Add(time.Second)); e != nil {
		return e
	}
	_, e := s.Control.Write(payload)
	return e
}

// hasTouches lets the periodic lease check skip idle and busy control sockets.
func (s *Source) hasTouches() bool {
	if !s.writer.TryLock() {
		return false
	}
	defer s.writer.Unlock()
	return len(s.touches) > 0 || s.input != nil && (s.input.held() || len(s.input.fallbackKeys) > 0)
}

// releaseTouches clears held keys and touches before a new lease takes effect.
func (s *Source) releaseTouches() {
	s.writer.Lock()
	defer s.writer.Unlock()
	if s.input != nil {
		s.input.release(s)
	}
	if s.cancelTouchesLocked() != nil {
		s.Control.Close()
	}
}

func (s *Source) cancelTouchesLocked() error {
	if len(s.touches) == 0 {
		return nil
	}
	releases := make([]byte, 0, 32*len(s.touches))
	for _, packet := range s.touches {
		packet[1] = 1
		clear(packet[22:]) // pressure, action button and buttons
		releases = append(releases, packet[:]...)
	}
	clear(s.touches)
	return s.writeLocked(releases)
}

// serverArgs builds only validated flags. Neither addresses nor user strings are embedded in Android shell code.
func serverArgs(c *config.Config, jar, scid, encoder, mode, address string, o Options, upstream, syncFrame bool) []string {
	interval := max(1, c.Int("SCRCPY_I_FRAME_INTERVAL", 1))
	options := fmt.Sprintf("i-frame-interval=%d", interval)
	lowLatency := c.Bool("SCRCPY_LOW_LATENCY_ENCODER_HINTS", true)
	raw := o.Mode == "raw"
	rockchip := raw && address != "" && encoder == "OMX.rk.video_encoder.avc" && o.FPS == 30 && interval == 1
	if rockchip && address == c.String("SCRCPY_RK_SHORT_GOP_TARGET", "") {
		options = "i-frame-interval:float=0.5,frame-rate=30"
		// Only this calibrated uplink needs a one-frame margin at the capture cutoff.
		if upstream {
			o.FPS = 31
		}
	} else if upstream && raw && lowLatency && o.FPS > 0 && o.FPS < 60 {
		if rockchip && !o.Auto && address == c.String("SCRCPY_RK_FIXED_GOP_TARGET", "") {
			options = "i-frame-interval:float=1.04"
		}
		options += ",frame-rate=" + strconv.Itoa(o.FPS)
	}
	switch mode {
	case "cbr":
		options += ",bitrate-mode=2"
	case "vbr":
		options += ",bitrate-mode=1"
	}
	if lowLatency {
		options += ",priority=0,latency=1"
	}
	level := strings.ToUpper(c.String("SCRCPY_SERVER_LOG_LEVEL", "VERBOSE"))
	if !slices.Contains([]string{"VERBOSE", "DEBUG", "INFO", "WARN", "ERROR"}, level) {
		level = "INFO"
	}
	args := []string{"shell"}
	if upstream && syncFrame && lowLatency {
		args = append(args, "SG_DISPLAY_THREAD=1")
	}
	args = append(args, "CLASSPATH="+jar, "app_process", "/", "com.genymobile.scrcpy.Server", "5.1", "scid="+scid, "tunnel_forward=true", "log_level="+level, "video_bit_rate="+strconv.Itoa(o.Bitrate), "video_codec=h264", "video_codec_options="+options, "audio=false", "clipboard_autosync=false")
	if upstream {
		args = append(args, "power_on=false", "cleanup=false")
	}
	if encoder != "" {
		args = append(args, "video_encoder="+encoder)
	}
	if o.Mode != "protocol" {
		args = append(args, "send_device_meta=false", "send_frame_meta="+strconv.FormatBool(o.Mode == "raw"))
		args = append(args, "send_stream_meta=false")
	}
	if o.Size > 0 {
		args = append(args, "max_size="+strconv.Itoa(o.Size))
	}
	if o.FPS > 0 {
		args = append(args, "max_fps="+strconv.Itoa(o.FPS))
	}
	return args
}

// supportsSyncFrame trusts only the patched package's explicit zip capability marker.
func supportsSyncFrame(path string) bool {
	archive, err := zip.OpenReader(path)
	if err != nil {
		return false
	}
	defer archive.Close()
	return archive.Comment == "ScrcpyGate:sync-frame-v1"
}

// dialVideo retries until Android accepts the socket. A local forward alone can accept too early.
func dialVideo(ctx context.Context, dial func(context.Context) (net.Conn, error), direct bool) (net.Conn, error) {
	for ctx.Err() == nil {
		conn, e := dial(ctx)
		if e == nil {
			if direct {
				return conn, nil
			}
			deadline := time.Now().Add(time.Second)
			if until, ok := ctx.Deadline(); ok && until.Before(deadline) {
				deadline = until
			}
			conn.SetReadDeadline(deadline)
			var b [1]byte
			if _, e = io.ReadFull(conn, b[:]); e == nil && b[0] == 0 {
				conn.SetReadDeadline(time.Time{})
				return conn, nil
			}
			conn.Close()
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(12 * time.Millisecond):
		}
	}
	return nil, ctx.Err()
}

// Open selects the direct local stream before attempting any Android launch.
func Open(ctx context.Context, c *config.Config, root string, adb device.ADB, d device.Device, status device.Status, opts Options, hub *rtc.Hub) (*Source, error) {
	if !device.Valid(d.Address, "") {
		return nil, errors.New("invalid scrcpy target")
	}
	if framebus.VideoEnabled(c, d.Address) {
		dir := framebus.Directory(c, d.Address)
		if dir == "" || ctx.Err() != nil {
			return nil, unavailable
		}
		conn, err := framebus.Dial(filepath.Join(dir, "video.sock"), time.Second)
		if err != nil {
			return nil, unavailable
		}
		return startFrameVideo(ctx, conn, dir, opts)
	}
	// A stale direct-mode request must never start a scrcpy server.
	if opts.FrameBus {
		return nil, unavailable
	}
	name, bitrate, mode := status.Resolve(opts.Bitrate, c.String("SCRCPY_BITRATE_MODE", "auto"), opts.Auto && opts.Mode == "raw")
	opts.Bitrate = bitrate
	var rate *rateState
	if opts.Auto {
		budget := max(100000, c.Rate("SG_AUTO_UPLINK_MBPS", 10000000)*4/5)
		rate = &rateState{ceiling: bitrate, target: min(bitrate, budget), budget: budget, prefer: c.String("SG_AUTO_RATE_POLICY", "controller_first") == "controller_first", done: make(chan struct{})}
		opts.Bitrate = rate.target
	}
	o := opts
	if name != "" {
		o.Size, o.FPS = status.Codec.Limits(opts.Size, opts.FPS, false)
	}
	var src *Source
	var e error
	// Retry an encoder rejection on the same transport before considering a WS fallback.
	start := func(bridge *rtc.Hub) (*Source, error) {
		src, err := startADB(ctx, c, root, adb, d, name, mode, o, bridge)
		if err == errCBR && ctx.Err() == nil {
			mode = "auto"
			return startADB(ctx, c, root, adb, d, name, mode, o, bridge)
		}
		return src, err
	}
	fallback := ""
	if !rtc.Enabled(c, d.Address) {
		fallback = "disabled"
	} else if hub != nil && o.Mode == "raw" {
		src, e = start(hub)
		if e != nil {
			fallback = rtc.FallbackReason(e)
		}
	}
	if src == nil && ctx.Err() == nil {
		src, e = start(nil)
	}
	if src == nil && e == nil {
		return nil, ctx.Err()
	}
	if e != nil && name != "" && ctx.Err() == nil {
		o.Size, o.FPS = status.Codec.Limits(opts.Size, opts.FPS, true)
		src, e = startADB(ctx, c, root, adb, d, "", "auto", o, nil)
	}
	if e == nil {
		src.rate = rate
		src.Fallback = fallback
	}
	return src, e
}

var errCBR = errors.New("CBR encoder did not produce a keyframe")

// startADB owns a unique remote JAR, abstract socket and process for one capture.
func startADB(parent context.Context, c *config.Config, root string, adb device.ADB, d device.Device, encoder, mode string, o Options, hub *rtc.Hub) (*Source, error) {
	var id [4]byte
	rand.Read(id[:])
	id[0] &= 0x7f
	scid := hex.EncodeToString(id[:])
	remote := "/data/local/tmp/scrcpygate-server-" + scid + ".jar"
	file := "scrcpy-server"
	const extension = "scrcpy-server-auto-5.1"
	syncFrame := o.Mode == "raw" && supportsSyncFrame(filepath.Join(root, extension))
	if o.Auto || syncFrame {
		file = extension
	}
	ctx, cancel := context.WithCancel(parent)
	var stream *rtc.Stream
	var video, control net.Conn
	var remove func()
	var workers sync.WaitGroup
	stop := sync.OnceFunc(func() {
		cancel()
		if video != nil {
			video.Close()
		}
		if control != nil {
			control.Close()
		}
		if stream != nil {
			stream.Close()
		}
		workers.Wait()
		if remove != nil {
			remove()
		}
		files := []string{"shell", "rm", "-f", remote}
		if hub != nil {
			files = append(files, "/data/local/tmp/sg-rtc-"+scid)
		}
		adb.Command(context.Background(), d.Address, 2*time.Second, files...)
	})
	ready := false
	defer func() {
		if !ready {
			stop()
		}
	}()
	if hub != nil {
		var err error
		stream, err = hub.Prepare(ctx, c, root, adb, d.Address, scid)
		if err != nil {
			return nil, err
		}
	}
	if _, e := adb.Command(ctx, d.Address, 15*time.Second, "push", filepath.Join(root, file), remote); e != nil {
		return nil, e
	}
	socket := "scrcpy_" + scid
	dial := func(ctx context.Context) (net.Conn, error) {
		return adb.Dial(ctx, d.Address, socket)
	}
	if adb.Dial == nil {
		port, cleanup, e := adb.Forward(ctx, d.Address, socket)
		if e != nil {
			return nil, e
		}
		remove = cleanup
		addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
		dial = func(ctx context.Context) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, "tcp", addr)
		}
	}
	args := append([]string{"-s", d.Address}, serverArgs(c, remote, scid, encoder, mode, d.Address, o, stream != nil, syncFrame && stream != nil)...)
	direct := adb.Dial != nil && stream == nil
	if direct {
		// The ADB service already acknowledged the device socket. A second tiny
		// packet can delay the control connection by a full TCP delayed ACK.
		args = append(args, "send_dummy_byte=false")
	}
	workers.Go(func() { defer cancel(); adb.Run(ctx, args...) })
	handshake, done := context.WithTimeout(ctx, time.Duration(max(1, c.Float("SCRCPY_SOCKET_READY_TIMEOUT", 8))*float64(time.Second)))
	defer done()
	var e error
	if stream != nil {
		if e = stream.Connected(handshake); e != nil {
			return nil, rtc.ErrUpstreamVideo
		}
		video = stream.Video
	} else if video, e = dialVideo(handshake, dial, direct); e != nil {
		return nil, e
	}
	if control, e = dial(handshake); e != nil {
		return nil, e
	}
	if e = ctx.Err(); e != nil {
		return nil, e
	}
	workers.Go(func() { <-ctx.Done(); video.Close(); control.Close() })
	// The control channel may reach EOF before the last buffered video frames.
	workers.Go(func() { io.Copy(io.Discard, control) })
	src := &Source{Video: video, Control: control, Options: o, Close: stop, RTC: stream}
	if o.Auto && o.Mode == "raw" && mode == "cbr" {
		// Android may accept both sockets before rejecting MediaFormat. Replay the verified GOP prefix.
		var prefix bytes.Buffer
		d := decoder{emit: func(Frame) {}}
		timeout := min(5.0, max(0.25, c.Float("SCRCPY_STREAM_HEALTH_TIMEOUT", 5)))
		video.SetReadDeadline(time.Now().Add(time.Duration(timeout * float64(time.Second))))
		if d.framed(io.TeeReader(io.LimitReader(video, maxPacket), &prefix), false, true) != nil {
			return nil, errCBR
		}
		video.SetReadDeadline(time.Time{})
		src.Video = io.MultiReader(&prefix, video)
	}
	if dir := framebus.Directory(c, d.Address); dir != "" {
		src.input = localInput(dir)
		workers.Go(func() { src.inputLoop(ctx) })
	}
	ready = true
	if syncFrame {
		src.syncRequests = make(chan struct{}, 1)
		workers.Go(func() { src.syncLoop(ctx) })
	}
	if syncFrame && stream != nil {
		workers.Go(func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-stream.Sync:
					src.RequestSyncFrame()
				}
			}
		})
	}
	return src, nil
}
