package device

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type Codec struct {
	Name     string          `json:"name"`
	Min      int             `json:"min"`
	Max      int             `json:"max"`
	CBR      bool            `json:"cbr"`
	VBR      bool            `json:"vbr"`
	Hardware *bool           `json:"hardware"`
	Sizes    map[string]bool `json:"sizes"`
}

var encoderName = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,160}$`)
var encoderSize = regexp.MustCompile(`^(1280x720|720x1280|1920x1080|1080x1920)@(24|30|60)$`)

// parseCodec validates the final line from the Android probe before using encoder options.
func parseCodec(raw string) *Codec {
	raw = strings.TrimSpace(raw)
	raw = raw[strings.LastIndex(raw, "\n")+1:]
	var c Codec
	if json.Unmarshal([]byte(raw), &c) != nil || !encoderName.MatchString(c.Name) || c.Min < 1 || c.Max < c.Min || c.Max > 2147483647 {
		return nil
	}
	for size := range c.Sizes {
		if !encoderSize.MatchString(size) {
			delete(c.Sizes, size)
		}
	}
	return &c
}

// codec runs the bundled capability probe with a unique JAR and cleans up even on cancellation.
func (m *Manager) codec(ctx context.Context, d Device) *Codec {
	jar := filepath.Join(m.root, "app", "codec", "codec-probe.jar")
	remote := "/data/local/tmp/scrcpygate-" + storage.Token(12) + ".jar"
	defer m.ADB.Command(context.Background(), d.Address, 2*time.Second, "shell", "rm", "-f", remote)
	if _, e := m.ADB.Command(ctx, d.Address, 3*time.Second, "push", jar, remote); e != nil {
		return nil
	}
	if _, e := m.ADB.Command(ctx, d.Address, 2*time.Second, "shell", "chmod", "444", remote); e != nil {
		return nil
	}
	out, e := m.ADB.Command(ctx, d.Address, time.Duration(max(1, m.cfg.Int("probe_timeout", 4)))*time.Second, "shell", "CLASSPATH="+remote, "app_process", "/", "CodecProbe")
	if e != nil {
		return nil
	}
	return parseCodec(out)
}

// Limits downgrades after explicit rejections in both orientations or an actual startup failure.
func (c *Codec) Limits(size, fps int, retry bool) (int, int) {
	if c == nil || len(c.Sizes) == 0 || size < 1280 || fps > 0 && fps < 24 {
		return size, fps
	}
	supported := func(width, rate int) (bool, int) {
		h := width * 9 / 16
		rejected := 0
		for _, key := range []string{fmt.Sprintf("%dx%d@%d", width, h, rate), fmt.Sprintf("%dx%d@%d", h, width, rate)} {
			if ok, known := c.Sizes[key]; ok {
				return true, rejected
			} else if known {
				rejected++
			}
		}
		return false, rejected
	}
	_, negative := supported(size, fps)
	if !retry && negative < 2 {
		return size, fps
	}
	for _, width := range []int{1920, 1280} {
		for _, rate := range []int{60, 30, 24} {
			if width <= size && (fps == 0 || rate <= fps) {
				if ok, _ := supported(width, rate); ok {
					return width, rate
				}
			}
		}
	}
	if retry && negative > 0 {
		return 960, 24
	}
	return size, fps
}

// Resolve respects the configured bitrate cap even below the probe's usable range.
func (c *Codec) Resolve(requested int, mode string) (string, int, string) {
	if c == nil || c.Min > requested || c.Max < 100000 {
		return "", requested, "auto"
	}
	if !(mode == "cbr" && c.CBR || mode == "vbr" && c.VBR) {
		mode = "auto"
	}
	return c.Name, min(requested, c.Max), mode
}
