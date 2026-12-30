package device

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
)

// TestResolveMode preserves fixed presets, explicit VBR and unidentified encoder defaults.
func TestResolveMode(t *testing.T) {
	c := &Codec{Name: "vendor.avc", Min: 100000, Max: 2000000, VBR: true}
	check := func(auto bool, mode, want string) {
		t.Helper()
		if name, rate, got := (Status{Codec: c}).Resolve(3000000, mode, auto); name != c.Name || rate != c.Max || got != want {
			t.Fatal(name, rate, got)
		}
	}
	check(true, "auto", "auto")
	c.CBR = true
	check(true, "auto", "cbr")
	check(false, "auto", "auto")
	check(true, "vbr", "vbr")
	c.CBR, c.Name = false, "OMX.google.h264.encoder"
	check(true, "auto", "cbr")
	check(true, "vbr", "vbr")
	check(false, "auto", "auto")
}

// TestSlowReDroidProbe retains the startup check even when Android times out enumerating codecs.
func TestSlowReDroidProbe(t *testing.T) {
	s := Status{probeEnabled: true, fingerprint: "redroid/redroid_x86_64/redroid_x86_64:12/test"}
	for _, tc := range []struct {
		auto       bool
		mode, want string
	}{
		{true, "auto", "cbr"}, {true, "vbr", "auto"}, {false, "auto", "auto"},
	} {
		if name, rate, got := s.Resolve(1000000, tc.mode, tc.auto); name != "" || rate != 1000000 || got != tc.want {
			t.Fatal("unexpected default encoder", name, rate, got)
		}
	}
	s.fingerprint = "other/board/device:12/test"
	if _, _, mode := s.Resolve(1000000, "auto", true); mode != "auto" {
		t.Fatal("untested vendor forced to CBR")
	}
}

// TestVideoEncoderList accepts only actual video encoder entries from the bundled scrcpy server.
func TestVideoEncoderList(t *testing.T) {
	out := `[server] List of video encoders:
    --video-codec=h264 --video-encoder=OMX.google.h264.encoder        (hybrid)
    --video-codec=h265 --video-encoder=c2.vendor.hevc.encoder
    --video-codec=h265 --video-encoder=c2.vendor.hevc.encoder
    --video-codec=av1 --video-encoder=c2.vendor.av1.encoder
    --video-codec=h265 --video-encoder=bad/name
    --video-codec=vp8 --video-encoder=other
[server] List of audio encoders:
    --audio-codec=aac --audio-encoder=audio`
	got, err := parseVideoEncoders(out)
	if err != nil || len(got) != 3 || len(got["h265"]) != 1 || got["h265"][0] != "c2.vendor.hevc.encoder" {
		t.Fatal(got, err)
	}
	for _, invalid := range []string{"", "--video-codec=av1 --video-decoder=foo", "[server] List of video encoders:\n--video-codec=h264 --video-encoder=bad/name"} {
		if _, err := parseVideoEncoders(invalid); err == nil {
			t.Fatal("accepted invalid device response", invalid)
		}
	}
}

// TestEncoderTimeout checks that an in-flight listing never holds up capture or starts another probe.
func TestEncoderTimeout(t *testing.T) {
	t.Setenv("probe_timeout", "")
	t.Setenv("SCRCPY_CODEC_PROBE", "true")
	t.Setenv("ADB_AUTOCONNECT", "true")
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`INSERT INTO devices(id,name,address,created_at) VALUES('a','A','usb','now')`); err != nil {
		t.Fatal(err)
	}
	m := New(db, &config.Config{}, filepath.Join("..", "..", ".."))
	start, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	m.ADB.Run = func(ctx context.Context, args ...string) (string, error) {
		cmd := strings.Join(args, " ")
		deadline, _ := ctx.Deadline()
		switch {
		case strings.Contains(cmd, "list_encoders=true"):
			if time.Until(deadline) < 6*time.Second {
				t.Error("background listing times out before ReDroid finishes enumerating")
			}
			if calls.Add(1) == 1 {
				close(start)
				<-release
			}
			return "", context.DeadlineExceeded
		case strings.Contains(cmd, "CodecProbe"):
			if time.Until(deadline) > 4*time.Second {
				t.Error("extended the foreground H.264 probe")
			}
			return `{"name":"avc.demo","min":1,"max":2000000}`, nil
		default:
			return "device", nil
		}
	}
	go func() { defer close(done); m.Check(t.Context(), "a", false) }()
	select {
	case <-start:
	case <-time.After(2 * time.Second):
		t.Fatal("listing not started")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	st := m.CheckCapture(ctx, "a")
	m.Check(ctx, "a", false)
	close(release)
	<-done
	m.Check(t.Context(), "a", false)
	if ctx.Err() != nil || st.Codec == nil || calls.Load() != 1 || m.VideoEncoders("a") != nil {
		t.Fatal("blocking, duplicate enumeration or invalid report")
	}
}

// TestCodecDiscovery exercises a passive heartbeat, first capture, reconnects and manual refresh.
func TestCodecDiscovery(t *testing.T) {
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`INSERT INTO devices(id,name,address,created_at) VALUES('dev','Demo','test-usb','today')`); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ADB_AUTOCONNECT", "false")
	t.Setenv("SCRCPY_CODEC_PROBE", "true")
	t.Setenv("cache_seconds", "86400")
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join("..", "..", "..")
	fingerprint := "Android/board/build:13/release-keys"
	pushes, removed, queries, lists := 0, 0, 0, 0
	makeMonitor := func() *Manager {
		m := New(db, cfg, root)
		m.ADB.Run = func(ctx context.Context, args ...string) (string, error) {
			switch strings.Join(args[2:], " ") {
			case "get-state":
				return "device", nil
			case "shell getprop ro.build.fingerprint":
				queries++
				return fingerprint, nil
			}
			switch {
			case args[2] == "push":
				pushes++
			case args[3] == "rm":
				removed++
			case args[3] == "chmod":
			case args[4] == "app_process":
				if strings.Contains(strings.Join(args, " "), "list_encoders=true cleanup=false") {
					lists++
					return "[server] List of video encoders:\n    --video-codec=h264 --video-encoder=avc.demo (sw)", nil
				}
				return `{"name":"avc.demo","min":1,"max":2000000,"sizes":{}}`, nil
			default:
				t.Fatal(args)
			}
			return "", nil
		}
		return m
	}
	m := makeMonitor()
	if st := m.Check(t.Context(), "dev", false); !st.OK || st.Codec != nil || queries != 0 || pushes != 0 {
		t.Fatal("passive monitor probed encoder")
	}
	check := func(m *Manager, force bool, want int) {
		t.Helper()
		var st Status
		if force {
			st = m.Check(t.Context(), "dev", true)
		} else {
			st = m.CheckCapture(t.Context(), "dev")
		}
		if st.Codec == nil || st.Codec.Name != "avc.demo" || pushes != want+lists || removed != want+lists {
			t.Fatal("codec", st.Codec, pushes, removed, want)
		}
	}
	check(m, false, 1)
	check(m, false, 1)
	if _, err := os.Stat(filepath.Join(db.Dir, "codec-cache.db")); !os.IsNotExist(err) {
		t.Fatal("codec opened a second database", err)
	}
	dir := db.Dir
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	check(makeMonitor(), false, 1)
	var count int
	if err := db.QueryRow("SELECT count(*) FROM codec_cache WHERE expires>unixepoch()").Scan(&count); err != nil || count != 1 {
		t.Fatal("missing persistent codec report", count, err)
	}
	if queries != 2 {
		t.Fatal("fingerprint checks", queries)
	}
	fingerprint = "new-version"
	check(makeMonitor(), false, 2)
	check(makeMonitor(), true, 3)
	if lists != 1 {
		t.Fatal("expected one manual enumeration, none on capture", lists)
	}
	if _, err := db.Exec("UPDATE codec_cache SET expires=0"); err != nil {
		t.Fatal(err)
	}
	check(makeMonitor(), false, 4)
	if err := db.QueryRow("SELECT count(*) FROM codec_cache").Scan(&count); err != nil || count != 1 {
		t.Fatal("stale cache", count, err)
	}
	fingerprint = ""
	check(makeMonitor(), false, 5)
	check(makeMonitor(), false, 6)
	fingerprint = "third-version"
	t.Setenv("ADB_AUTOCONNECT", "true")
	m = makeMonitor()
	for _, monitor := range []*Manager{m, m, makeMonitor()} {
		monitor.Check(t.Context(), "dev", false)
		if encoders := monitor.VideoEncoders("dev"); len(encoders["h264"]) != 1 || len(encoders["h265"]) != 0 || lists != 2 {
			t.Fatal("invalid list or duplicate discovery", encoders, lists)
		}
	}
	expires := time.Now().Unix() + 30
	if _, err := db.Exec("UPDATE codec_cache SET expires=?", expires); err != nil {
		t.Fatal(err)
	}
	m = makeMonitor()
	m.Check(t.Context(), "dev", false)
	if got := m.lists["dev"].expires; got != expires {
		t.Errorf("extended persistent list expiry from %d to %d", expires, got)
	}
	m.lists["dev"].expires = time.Now().Unix()
	if m.VideoEncoders("dev") != nil {
		t.Error("expired encoder report remains visible")
	}
	t.Setenv("SCRCPY_CODEC_PROBE", "false")
	m.Check(t.Context(), "dev", true)
	if m.VideoEncoders("dev") != nil || lists != 2 {
		t.Fatal("disabled discovery must clear results")
	}
}
