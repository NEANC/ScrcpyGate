package device

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
)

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
	pushes, removed, queries := 0, 0, 0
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
		if st.Codec == nil || st.Codec.Name != "avc.demo" || pushes != want || removed != want {
			t.Fatal("codec", st.Codec, pushes, removed, want)
		}
	}
	check(m, false, 1)
	check(m, false, 1)
	check(makeMonitor(), false, 1)
	if queries != 2 {
		t.Fatal("fingerprint checks", queries)
	}
	if os.Getenv("SG_PYTHON_INTEROP") == "1" {
		t.Setenv("WEB_SCRCPY_DATA_DIR", db.Dir)
		cmd := exec.Command("python", "-c", `from app import codec_probe as probe
import hashlib,json
key=hashlib.sha256(json.dumps(["dev","test-usb","Android/board/build:13/release-keys"]).encode()+probe.JAR.read_bytes()+b"86400").hexdigest()
assert probe._cache(key)["name"]=="avc.demo"
probe._cache(key,dict(name="avc.demo",min=1,max=3000000))`)
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatal(err, string(out))
		}
		if st := makeMonitor().CheckCapture(t.Context(), "dev"); st.Codec == nil || st.Codec.Max != 3000000 {
			t.Fatal("Python cache row ignored")
		}
	}
	fingerprint = "new-version"
	check(makeMonitor(), false, 2)
	check(makeMonitor(), true, 3)
	fingerprint = ""
	check(makeMonitor(), false, 4)
	check(makeMonitor(), false, 5)
}
