package mirror

import (
	"archive/zip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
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
}
type Source struct {
	Video, Control net.Conn
	Version        string
	Options        Options
	Close          func()
	writer         sync.Mutex
	touches        map[uint64][32]byte
	rate           *rateState
	RTC            *rtc.Stream
	Fallback       string
	syncRequests   chan struct{}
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
			s.Send([]byte{126})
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
	if len(payload) != 32 || payload[0] != 2 {
		return s.writeLocked(ControlWire(payload, s.Version))
	}
	id := be.Uint64(payload[2:])
	_, down := s.touches[id]
	if payload[1] == 0 {
		// Both bundled scrcpy versions accept at most ten simultaneous pointers.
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
	return len(s.touches) > 0
}

// releaseTouches sends UP at each last position before a different owner can send DOWN.
func (s *Source) releaseTouches() {
	s.writer.Lock()
	defer s.writer.Unlock()
	if len(s.touches) == 0 {
		return
	}
	releases := make([]byte, 0, 32*len(s.touches))
	for _, packet := range s.touches {
		packet[1] = 1
		clear(packet[22:]) // pressure, action button and buttons
		releases = append(releases, packet[:]...)
	}
	clear(s.touches)
	if s.writeLocked(releases) != nil {
		s.Control.Close()
	}
}

// serverArgs builds only validated flags. Neither addresses nor user strings are embedded in Android shell code.
func serverArgs(c *config.Config, version, jar, scid, encoder, mode, address string, o Options, upstream, syncFrame bool) []string {
	interval := max(1, c.Int("SCRCPY_I_FRAME_INTERVAL", 1))
	options := fmt.Sprintf("i-frame-interval=%d", interval)
	lowLatency := c.Bool("SCRCPY_LOW_LATENCY_ENCODER_HINTS", true)
	raw := version == "5.1" && o.Mode == "raw"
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
	args = append(args, "CLASSPATH="+jar, "app_process", "/", "com.genymobile.scrcpy.Server", version, "scid="+scid, "tunnel_forward=true", "log_level="+level, "video_bit_rate="+strconv.Itoa(o.Bitrate), "video_codec=h264", "video_codec_options="+options, "audio=false", "clipboard_autosync=false")
	if upstream {
		args = append(args, "power_on=false", "cleanup=false")
	}
	if encoder != "" {
		args = append(args, "video_encoder="+encoder)
	}
	if o.Mode != "protocol" {
		args = append(args, "send_device_meta=false", "send_frame_meta="+strconv.FormatBool(o.Mode == "raw"))
		if version == "5.1" {
			args = append(args, "send_stream_meta=false")
		} else {
			args = append(args, "send_codec_meta=false")
		}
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

// Open retries a failed vendor encoder once with Android's default encoder.
func Open(ctx context.Context, c *config.Config, root string, adb device.ADB, d device.Device, codec *device.Codec, opts Options, hub *rtc.Hub) (*Source, error) {
	version := c.String("SCRCPY_SERVER_VERSION", "3.1")
	if version != "3.1" && version != "5.1" || !device.Valid(d.Address, "") {
		return nil, errors.New("invalid scrcpy target")
	}
	name, bitrate, mode := codec.Resolve(opts.Bitrate, c.String("SCRCPY_BITRATE_MODE", "auto"))
	opts.Bitrate = bitrate
	var rate *rateState
	if opts.Auto {
		budget := max(100000, c.Rate("SG_AUTO_UPLINK_MBPS", 10000000)*4/5)
		rate = &rateState{ceiling: bitrate, target: min(bitrate, budget), budget: budget, prefer: c.String("SG_AUTO_RATE_POLICY", "shared") == "controller_first", done: make(chan struct{})}
		opts.Bitrate = rate.target
	}
	o := opts
	if name != "" {
		o.Size, o.FPS = codec.Limits(opts.Size, opts.FPS, false)
	}
	var src *Source
	var e error
	attempt := hub != nil && version == "5.1" && o.Mode == "raw" && rtc.Enabled(c, d.Address)
	fallback := ""
	if attempt {
		src, e = startADB(ctx, c, root, adb, d, version, name, mode, o, hub)
		if e != nil {
			fallback = rtc.FallbackReason(e)
		}
	}
	if src == nil && ctx.Err() == nil {
		src, e = startADB(ctx, c, root, adb, d, version, name, mode, o, nil)
	}
	if src == nil && e == nil {
		return nil, ctx.Err()
	}
	if e != nil && name != "" && ctx.Err() == nil {
		o.Size, o.FPS = codec.Limits(opts.Size, opts.FPS, true)
		src, e = startADB(ctx, c, root, adb, d, version, "", "auto", o, nil)
	}
	if e == nil {
		src.rate = rate
		src.Fallback = fallback
	}
	return src, e
}

// startADB owns a unique remote JAR, abstract socket and process for one capture.
func startADB(parent context.Context, c *config.Config, root string, adb device.ADB, d device.Device, version, encoder, mode string, o Options, hub *rtc.Hub) (*Source, error) {
	var id [4]byte
	rand.Read(id[:])
	id[0] &= 0x7f
	scid := hex.EncodeToString(id[:])
	remote := "/data/local/tmp/scrcpygate-server-" + scid + ".jar"
	file := "scrcpy-server"
	if version == "5.1" {
		file += "-v5.1"
	}
	if o.Auto {
		file = "scrcpy-server-auto-" + version
	}
	syncFrame := version == "5.1" && o.Mode == "raw" && supportsSyncFrame(filepath.Join(root, "scrcpy-server-auto-5.1"))
	if syncFrame {
		file = "scrcpy-server-auto-5.1"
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
	args := append([]string{"-s", d.Address}, serverArgs(c, version, remote, scid, encoder, mode, d.Address, o, stream != nil, syncFrame && stream != nil)...)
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
	ready = true
	src := &Source{Video: video, Control: control, Version: version, Options: o, Close: stop, RTC: stream}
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
