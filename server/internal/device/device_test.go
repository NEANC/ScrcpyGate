package device

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"net"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// TestMonitor exercises USB heartbeats, incident deduplication and scoped forward cleanup using a fake ADB.
func TestMonitor(t *testing.T) {
	db, e := storage.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	if _, e = db.Exec(`INSERT INTO devices(id,name,address,created_at) VALUES ('a','A','emulator-5554','now'),('b','B','USB2','now')`); e != nil {
		t.Fatal(e)
	}
	t.Setenv("SCRCPY_CODEC_PROBE", "false")
	t.Setenv("ADB_HEARTBEAT_CONCURRENCY", "2")
	cfg, e := config.Load()
	if e != nil {
		t.Fatal(e)
	}
	var mu sync.Mutex
	var commands []string
	var probes, alerts atomic.Int32
	bothStarted := make(chan struct{})
	var offline atomic.Bool
	m := New(db, cfg, ".")
	m.ADB.Run = func(ctx context.Context, args ...string) (string, error) {
		msg := strings.Join(args, " ")
		mu.Lock()
		commands = append(commands, msg)
		mu.Unlock()
		switch {
		case strings.HasSuffix(msg, "get-state"):
			// Keep the first probe in flight until the second actually starts.
			if probes.Add(1) == 2 {
				close(bothStarted)
			}
			select {
			case <-bothStarted:
			case <-ctx.Done():
				t.Error("device probes did not overlap")
				return "", ctx.Err()
			}
			if offline.Load() {
				return "offline", nil
			}
			return "device", nil
		case strings.Contains(msg, "forward tcp:0"):
			return "9876", nil
		}
		return "", nil
	}
	m.OnChange = func(d Device, old, next Status) {
		if old.State == "online" && next.State == "offline" {
			alerts.Add(1)
		}
	}
	ctx := context.Background()
	m.CheckAll(ctx)
	if probes.Load() != 2 || !m.Status("a").OK || !m.Status("b").OK {
		t.Fatal("initial probe failed", probes.Load(), m.Snapshot())
	}
	offline.Store(true)
	for range 2 {
		m.Check(ctx, "a", true)
	}
	if alerts.Load() != 1 || m.Status("a").Seen == nil {
		t.Fatal("incident", alerts.Load())
	}
	offline.Store(false)
	m.Check(ctx, "a", true)
	if !m.Status("a").OK {
		t.Fatal("no recovery")
	}
	port, remove, e := m.ADB.Forward(ctx, "USB2", "scrcpy_1234")
	if e != nil || port != 9876 {
		t.Fatal(port, e)
	}
	remove()
	remove()
	if !slices.Contains(commands, "-s USB2 forward --remove tcp:9876") || strings.Count(strings.Join(commands, " "), "--remove") != 1 {
		t.Fatal(commands)
	}
	if _, e = db.Exec("DELETE FROM devices WHERE id='b'"); e != nil {
		t.Fatal(e)
	}
	m.CheckAll(ctx)
	if m.Status("b").State != "unknown" {
		t.Fatal("retired status")
	}
}

// TestValidDeviceAddress covers accepted and rejected ADB target identifiers.
func TestValidDeviceAddress(t *testing.T) {
	for _, bad := range []string{"-a", "example.test", "10.0.0.1:0", "host:abc", "host:65536", "bad\nserial"} {
		if Valid(bad, "name") {
			t.Fatal(bad)
		}
	}
	for _, good := range []string{"[::1]:5555", "emulator-5554", "localhost:5555", "USB01"} {
		if !Valid(good, "name") {
			t.Fatal(good)
		}
	}
}

// TestCodecLimits does not extrapolate from one unsupported screen orientation.
func TestCodecLimits(t *testing.T) {
	codec := parseCodec(`{"name":"c2.encoder","min":1000,"max":8000000,"cbr":true,"sizes":{"1920x1080@60":false,"1280x720@30":true}}`)
	if codec == nil {
		t.Fatal("probe")
	}
	if width, rate := codec.Limits(1920, 60, false); width != 1920 || rate != 60 {
		t.Fatal(width, rate)
	}
	codec.Sizes["1080x1920@60"] = false
	if width, rate := codec.Limits(1920, 60, false); width != 1280 || rate != 30 {
		t.Fatal(width, rate)
	}
	if parseCodec(`{"name":"bad value","min":2,"max":3}`) != nil {
		t.Fatal("malformed codec")
	}
}

// TestNetworkHeartbeat permits connect only when enabled and never probes a disabled device.
func TestNetworkHeartbeat(t *testing.T) {
	db, e := storage.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	listener, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer listener.Close()
	if _, e = db.Exec("INSERT INTO devices(id,name,address,created_at) VALUES ('d','local',?,'today')", listener.Addr().String()); e != nil {
		t.Fatal(e)
	}
	t.Setenv("ADB_AUTOCONNECT", "false")
	t.Setenv("SCRCPY_CODEC_PROBE", "false")
	cfg, _ := config.Load()
	m := New(db, cfg, ".")
	attempts := 0
	m.ADB.Run = func(ctx context.Context, args ...string) (string, error) {
		if args[0] == "connect" {
			attempts++
		}
		if attempts == 0 {
			return "offline", nil
		}
		return "device", nil
	}
	if v := m.Check(t.Context(), "d", true); v.OK || attempts != 0 || v.Latency == nil {
		t.Fatal(v)
	}
	t.Setenv("ADB_AUTOCONNECT", "true")
	if v := m.Check(t.Context(), "d", true); !v.OK || attempts != 1 {
		t.Fatal(v)
	}
	if _, e = db.Exec("UPDATE devices SET enabled=0"); e != nil {
		t.Fatal(e)
	}
	if v := m.Check(t.Context(), "d", true); v.State != "disabled" {
		t.Fatal(v)
	}
}
