package mirror

import (
	"archive/zip"
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/device"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rtc"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestSyncFrameCapability accepts only the versioned marker from the patched server package.
func TestSyncFrameCapability(t *testing.T) {
	path := t.TempDir() + "/server.jar"
	writeArchive := func(comment string) {
		t.Helper()
		file, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		archive := zip.NewWriter(file)
		archive.SetComment(comment)
		if err = archive.Close(); err != nil {
			t.Fatal(err)
		}
		if err = file.Close(); err != nil {
			t.Fatal(err)
		}
	}
	writeArchive("ScrcpyGate:sync-frame-v1")
	if !supportsSyncFrame(path) {
		t.Fatal("patched package not detected")
	}
	writeArchive("ScrcpyGate:sync-frame-v0")
	if supportsSyncFrame(path) {
		t.Fatal("unknown package capability accepted")
	}
	if supportsSyncFrame(t.TempDir() + "/missing.jar") {
		t.Fatal("missing package accepted")
	}
}

// TestRequestSyncFrameCoalesces sends one encoder hint for concurrent viewers.
func TestRequestSyncFrameCoalesces(t *testing.T) {
	local, remote := net.Pipe()
	defer local.Close()
	defer remote.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	src := &Source{Control: local, syncRequests: make(chan struct{}, 1)}
	go src.syncLoop(ctx)
	got := make(chan byte, 2)
	go func() {
		var b [1]byte
		for range 2 {
			if _, err := io.ReadFull(remote, b[:]); err != nil {
				return
			}
			got <- b[0]
		}
	}()
	results := make(chan bool, 16)
	for range 16 {
		go func() { results <- src.RequestSyncFrame() }()
	}
	for range 16 {
		if !<-results {
			t.Fatal("supported request rejected")
		}
	}
	select {
	case b := <-got:
		if b != 126 {
			t.Fatal(b)
		}
	case <-time.After(time.Second):
		t.Fatal("sync request was not sent")
	}
	select {
	case b := <-got:
		t.Fatalf("duplicate request sent: %d", b)
	case <-time.After(50 * time.Millisecond):
	}
	// Another decoder may lose its reference while the encoder is rate-limited.
	src.RequestSyncFrame()
	select {
	case b := <-got:
		if b != 126 {
			t.Fatal(b)
		}
	case <-time.After(time.Second):
		t.Fatal("recovery request lost during cooldown")
	}
	unsupported := &Source{}
	if unsupported.RequestSyncFrame() {
		t.Fatal("unsupported source accepted request")
	}
}

// TestTransport uses a real pair of TCP channels and a fake ADB launcher. Nothing accesses an Android host.
func TestTransport(t *testing.T) {
	listener, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer listener.Close()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	var removed, stopped atomic.Bool
	var launcher atomic.Value
	adb := device.ADB{Run: func(ctx context.Context, args ...string) (string, error) {
		cmd := strings.Join(args, " ")
		switch {
		case strings.Contains(cmd, "forward tcp:0"):
			return port, nil
		case strings.Contains(cmd, "forward --remove"):
			removed.Store(true)
		case strings.Contains(cmd, "app_process"):
			launcher.Store(cmd)
			<-ctx.Done()
			stopped.Store(true)
		}
		return "", nil
	}}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	received := make(chan byte, 1)
	go func() {
		video, e := listener.Accept()
		if e != nil {
			return
		}
		defer video.Close()
		video.Write([]byte{0})
		control, e := listener.Accept()
		if e != nil {
			return
		}
		defer control.Close()
		video.Write(streamFixture("raw"))
		var b [1]byte
		if _, e = io.ReadFull(control, b[:]); e == nil {
			received <- b[0]
		}
	}()
	t.Setenv("SG_RTC_TARGET", "emulator-5554")
	c, e := config.Load()
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("SG_AUTO_RATE_POLICY", "")
	t.Setenv("SG_AUTO_UPLINK_MBPS", "")
	opts := Options{Profile: "balanced", Bitrate: 3000000, Size: 1280, FPS: 30, Mode: "raw", Auto: true}
	codec := &device.Codec{Name: "OMX.google.h264.encoder", Min: 100000, Max: 8000000}
	src, e := Open(ctx, c, ".", adb, device.Device{Address: "emulator-5554"}, device.Status{Codec: codec}, opts, &rtc.Hub{})
	if e != nil {
		t.Fatal(e)
	}
	defer src.Close()
	if src.Fallback != "upstream_prepare" || src.RTC != nil {
		t.Fatal("failed RTC setup did not fall back")
	}
	if src.rate == nil || !src.rate.prefer || src.rate.budget != 8000000 || src.rate.target != 3000000 {
		t.Fatalf("unexpected auto budget: %+v", src.rate)
	}
	if strings.Contains(launcher.Load().(string), "send_dummy_byte=false") {
		t.Fatal("forwarded connections still need the listener acknowledgement")
	}
	if e = src.Send([]byte{5}); e != nil {
		t.Fatal(e)
	}
	select {
	case msg := <-received:
		if msg != 5 {
			t.Fatal(msg)
		}
	case <-ctx.Done():
		t.Fatal("control write timeout")
	}
	var n int
	ReadStream(src.Video, src.Options.Mode, func(p Frame) { n++ })
	src.Close()
	if n != 2 || !stopped.Load() || !removed.Load() {
		t.Fatal(n, stopped.Load(), removed.Load())
	}
	cmd := launcher.Load().(string)
	for _, arg := range []string{"Server 5.1", "video_codec=h264", "bitrate-mode=2", "send_frame_meta=true", "send_stream_meta=false", "max_size=1280", "scid="} {
		if !strings.Contains(cmd, arg) {
			t.Fatal(cmd)
		}
	}
}

// TestAutoCBRRetry simulates Android accepting both sockets but returning only configuration.
func TestAutoCBRRetry(t *testing.T) {
	t.Setenv("SCRCPY_BITRATE_MODE", "auto")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	commands := make(chan string, 3)
	adb := device.ADB{Run: func(ctx context.Context, args ...string) (string, error) {
		if cmd := strings.Join(args, " "); strings.Contains(cmd, "app_process") {
			commands <- cmd
			<-ctx.Done()
		}
		return "", nil
	}}
	calls := 0
	adb.Dial = func(ctx context.Context, target, socket string) (net.Conn, error) {
		a, b := net.Pipe()
		calls++
		if calls%2 == 1 {
			data := streamFixture("raw")
			if calls == 1 {
				data = data[:39]
			}
			go func() { defer b.Close(); b.Write(data) }()
		} else {
			t.Cleanup(func() { b.Close() })
		}
		return a, nil
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	opts := Options{Bitrate: 1000000, Auto: true, Mode: "raw"}
	codec := &device.Codec{Name: "c2.android.avc.encoder", Min: 100000, Max: 8000000}
	src, err := Open(ctx, cfg, ".", adb, device.Device{Address: "emulator-5554"}, device.Status{Codec: codec}, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	var key bool
	ReadStream(src.Video, "raw", func(f Frame) { key = key || f.Key })
	if !key || calls != 4 || !strings.Contains(<-commands, "bitrate-mode=2") || strings.Contains(<-commands, "bitrate-mode=") {
		t.Fatal("expected a clean retry without CBR", calls, key)
	}
}

// TestOpenUsesSyncServer starts a raw 5.1 capture with a marked package and requests an IDR.
func TestOpenUsesSyncServer(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	root := t.TempDir()
	file, err := os.Create(filepath.Join(root, "scrcpy-server-auto-5.1"))
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(file)
	if err = archive.SetComment("ScrcpyGate:sync-frame-v1"); err != nil {
		t.Fatal(err)
	}
	if err = archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	var pushed, launcher atomic.Value
	var sockets []string
	launched := make(chan struct{})
	adb := device.ADB{Run: func(ctx context.Context, args ...string) (string, error) {
		cmd := strings.Join(args, " ")
		switch {
		case strings.Contains(cmd, " forward "):
			t.Error("a direct connection must not allocate a local forward")
			return "", unavailable
		case strings.Contains(cmd, "push"):
			pushed.Store(cmd)
		case strings.Contains(cmd, "app_process"):
			launcher.Store(cmd)
			close(launched)
			<-ctx.Done()
		}
		return "", nil
	}}
	// The first attempt precedes the Android listener becoming ready.
	adb.Dial = func(ctx context.Context, target, socket string) (net.Conn, error) {
		if target != "emulator-5554" || !strings.HasPrefix(socket, "scrcpy_") {
			t.Fatal(target, socket)
		}
		sockets = append(sockets, socket)
		if len(sockets) == 1 {
			return nil, unavailable
		}
		return new(net.Dialer).DialContext(ctx, "tcp", listener.Addr().String())
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	received := make(chan byte, 1)
	go func() {
		video, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		defer video.Close()
		control, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		defer control.Close()
		var b [1]byte
		if _, acceptErr = io.ReadFull(control, b[:]); acceptErr == nil {
			received <- b[0]
		}
	}()
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	cfg = cfg.Encoder(`{"webrtc":false}`)
	src, err := Open(ctx, cfg, root, adb, device.Device{Address: "emulator-5554"}, device.Status{}, Options{Mode: "raw", Bitrate: 3000000, Size: 1280, FPS: 30}, &rtc.Hub{})
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if src.Fallback != "disabled" {
		t.Fatal("missing per-device WebRTC opt-out", src.Fallback)
	}
	select {
	case <-launched:
	case <-ctx.Done():
		t.Fatal("scrcpy process did not start")
	}
	if src.syncRequests == nil || !strings.Contains(pushed.Load().(string), "scrcpy-server-auto-5.1") {
		t.Fatal("marked package was not selected")
	}
	if len(sockets) != 3 || sockets[0] != sockets[1] || sockets[1] != sockets[2] || !strings.Contains(launcher.Load().(string), "scid="+sockets[0][7:]) {
		t.Fatalf("video and control did not connect to one capture: %v", sockets)
	}
	if strings.Contains(launcher.Load().(string), "SG_DISPLAY_THREAD") {
		t.Fatal("non-RTC capture received RTC display tuning")
	}
	if !strings.Contains(launcher.Load().(string), "send_dummy_byte=false") {
		t.Fatal("a direct ADB connection should start with video data")
	}
	if !src.RequestSyncFrame() {
		t.Fatal("sync request rejected")
	}
	select {
	case packet := <-received:
		if packet != 126 {
			t.Fatal(packet)
		}
	case <-ctx.Done():
		t.Fatal("sync request did not reach the encoder")
	}
}

// TestEncoderHints keeps tested Rockchip workarounds scoped to the chosen transport and target.
func TestEncoderHints(t *testing.T) {
	t.Setenv("SCRCPY_RK_FIXED_GOP_TARGET", "demo")
	t.Setenv("SCRCPY_RK_SHORT_GOP_TARGET", "")
	t.Setenv("SCRCPY_LOW_LATENCY_ENCODER_HINTS", "true")
	t.Setenv("SCRCPY_I_FRAME_INTERVAL", "1")
	c, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	o := Options{Mode: "raw", FPS: 30, Bitrate: 3000000}
	const rk = "OMX.rk.video_encoder.avc"
	command := func(target, name string, rtc, sync bool) string {
		return strings.Join(serverArgs(c, "test.jar", "01234567", name, "auto", target, o, rtc, sync), " ")
	}
	fixed := command("demo", rk, true, true)
	if !strings.Contains(fixed, "shell SG_DISPLAY_THREAD=1 CLASSPATH=") || !strings.Contains(fixed, "i-frame-interval:float=1.04,frame-rate=30,") || !strings.Contains(fixed, "max_fps=30") {
		t.Fatal(fixed)
	}
	for _, cmd := range []string{command("peer", rk, true, true), command("demo", "", true, true), command("demo", rk, false, false)} {
		if strings.Contains(cmd, "interval:float") {
			t.Fatal(cmd)
		}
	}
	o.Auto = true
	if cmd := command("demo", rk, true, false); !strings.Contains(cmd, "i-frame-interval=1,frame-rate=30,") || strings.Contains(cmd, "SG_DISPLAY_THREAD") {
		t.Fatal(cmd)
	}
	o.Auto = false
	t.Setenv("SCRCPY_RK_SHORT_GOP_TARGET", "demo")
	if short := command("demo", rk, true, true); !strings.Contains(short, "interval:float=0.5,frame-rate=30") || !strings.Contains(short, "max_fps=31") {
		t.Fatal(short)
	}
	if fallback := command("demo", rk, false, false); !strings.Contains(fallback, "max_fps=30") || strings.Contains(fallback, "power_on=") {
		t.Fatal(fallback)
	}
	o.FPS = 24
	if cmd := command("demo", rk, true, false); !strings.Contains(cmd, "frame-rate=24") || strings.Contains(cmd, "interval:float") {
		t.Fatal(cmd)
	}
	t.Setenv("SCRCPY_LOW_LATENCY_ENCODER_HINTS", "false")
	if cmd := command("demo", rk, true, true); strings.Contains(cmd, "frame-rate=") || strings.Contains(cmd, "SG_DISPLAY_THREAD") {
		t.Fatal(cmd)
	}
}
