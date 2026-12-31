package device

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"os"
	"path/filepath"
	"regexp"
	"slices"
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

// probeKey keeps the old H.264 cache format and isolates different probe binaries.
func probeKey(d Device, fingerprint, jar string, ttl int) string {
	if fingerprint == "" {
		return ""
	}
	data, err := os.ReadFile(jar)
	if err != nil {
		return ""
	}
	h := sha256.New()
	fmt.Fprintf(h, "[%+q, %+q, %+q]", d.ID, d.Address, fingerprint)
	h.Write(data)
	fmt.Fprint(h, ttl)
	return fmt.Sprintf("%x", h.Sum(nil))
}

// cachedProbe reads successful reports only for a known device build.
func (m *Manager) cachedProbe(ctx context.Context, key string, force bool) (string, int64) {
	var raw string
	var expires int64
	if key != "" && !force {
		m.DB.QueryRowContext(ctx, "SELECT report,expires FROM codec_cache WHERE id=? AND expires>?", key, time.Now().Unix()).Scan(&raw, &expires)
	}
	return raw, expires
}

// saveProbe shares the existing bounded-lifetime SQLite cache between both reports.
func (m *Manager) saveProbe(ctx context.Context, key string, report any, ttl int) {
	if key == "" || ctx.Err() != nil {
		return
	}
	raw, err := json.Marshal(report)
	if err != nil {
		return
	}
	now := time.Now().Unix()
	m.DB.ExecContext(ctx, "DELETE FROM codec_cache WHERE expires<=?", now)
	m.DB.ExecContext(ctx, "INSERT OR REPLACE INTO codec_cache(id,expires,report) VALUES(?,?,?)", key, now+int64(ttl), string(raw))
}

// codec keeps the detailed H.264 probe independent of additional encoder discovery.
func (m *Manager) codec(ctx context.Context, d Device, fingerprint string, force bool) *Codec {
	jar := filepath.Join(m.root, "app", "codec", "codec-probe.jar")
	ttl := m.cfg.Int("cache_seconds", 86400)
	key := probeKey(d, fingerprint, jar, ttl)
	raw, _ := m.cachedProbe(ctx, key, force)
	if cached := parseCodec(raw); cached != nil {
		return cached
	}
	result := parseCodec(m.runProbe(ctx, d, jar, 4, "CodecProbe"))
	if result != nil {
		m.saveProbe(ctx, key, result, ttl)
	}
	return result
}

// runProbe uses a private JAR path and cleans it up even after cancellation.
func (m *Manager) runProbe(ctx context.Context, d Device, jar string, defaultSeconds int, args ...string) string {
	remote := "/data/local/tmp/scrcpygate-" + storage.Token(12) + ".jar"
	defer m.ADB.Command(context.Background(), d.Address, 2*time.Second, "shell", "rm", "-f", remote)
	if _, e := m.ADB.Command(ctx, d.Address, 3*time.Second, "push", jar, remote); e != nil {
		return ""
	}
	if _, e := m.ADB.Command(ctx, d.Address, 2*time.Second, "shell", "chmod", "444", remote); e != nil {
		return ""
	}
	command := append([]string{"shell", "CLASSPATH=" + remote, "app_process", "/"}, args...)
	out, e := m.ADB.Command(ctx, d.Address, time.Duration(max(1, m.cfg.Int("probe_timeout", defaultSeconds)))*time.Second, command...)
	if e != nil {
		return ""
	}
	return out
}

// parseVideoEncoders reads only scrcpy encoder rows, never Android decoder or XML entries.
func parseVideoEncoders(output string) (map[string][]string, error) {
	names := map[string][]string{}
	listed := false
	for line := range strings.SplitSeq(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || !strings.HasPrefix(fields[0], "--video-codec=") || !strings.HasPrefix(fields[1], "--video-encoder=") {
			continue
		}
		codec := strings.TrimPrefix(fields[0], "--video-codec=")
		name := strings.TrimPrefix(fields[1], "--video-encoder=")
		if !encoderName.MatchString(name) {
			continue
		}
		listed = true
		switch codec {
		case "h264", "h265", "av1":
			if !slices.Contains(names[codec], name) {
				names[codec] = append(names[codec], name)
			}
		}
	}
	if !listed {
		return nil, fmt.Errorf("no video encoder entries")
	}
	return names, nil
}

type encoderList struct {
	address, fingerprint string
	expires              int64
	names                map[string][]string
}

// VideoEncoders returns immutable candidates only to the administrator device catalog.
func (m *Manager) VideoEncoders(id string) map[string][]string {
	m.mu.Lock()
	defer m.mu.Unlock()
	st, list := m.status[id], m.lists[id]
	if list == nil || list.expires <= time.Now().Unix() || !st.OK || !st.probeEnabled || st.address != list.address || st.fingerprint != list.fingerprint {
		return nil
	}
	return list.names
}

// listEncoders runs outside the capture probe lock, once per device and probe interval.
func (m *Manager) listEncoders(ctx context.Context, id string, st Status, force bool) {
	if !st.OK || !st.probeEnabled || !force && !m.cfg.Bool("ADB_AUTOCONNECT", true) {
		return
	}
	m.mu.Lock()
	prev := m.lists[id]
	if prev != nil && prev.address == st.address && prev.fingerprint == st.fingerprint &&
		(prev.expires == 0 || !force && prev.expires > time.Now().Unix()) {
		m.mu.Unlock()
		return
	}
	list := &encoderList{address: st.address, fingerprint: st.fingerprint}
	m.lists[id] = list
	m.mu.Unlock()

	d := Device{ID: id, Address: st.address}
	jar := filepath.Join(m.root, "scrcpy-server-auto-5.1")
	ttl := m.cfg.Int("cache_seconds", 86400)
	key := probeKey(d, st.fingerprint, jar, ttl)
	var names map[string][]string
	raw, expires := m.cachedProbe(ctx, key, force)
	if raw == "" || json.Unmarshal([]byte(raw), &names) != nil || names == nil {
		// ReDroid can spend over five seconds enumerating Android codecs.
		out := m.runProbe(ctx, d, jar, 8, "com.genymobile.scrcpy.Server", "5.1", "list_encoders=true", "cleanup=false")
		var err error
		names, err = parseVideoEncoders(out)
		if err != nil {
			ttl = m.cfg.Int("retry_seconds", 300)
		} else {
			m.saveProbe(ctx, key, names, ttl)
		}
		expires = time.Now().Unix() + int64(ttl)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.lists[id] != list {
		return
	}
	if ctx.Err() != nil {
		delete(m.lists, id)
		return
	}
	list.names = names
	list.expires = expires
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
func (s Status) Resolve(requested int, mode string, auto bool) (string, int, string) {
	c := s.Codec
	// ReDroid enumeration can outlast the foreground probe. Try its default encoder without extending startup.
	if c == nil && auto && mode != "vbr" && s.probeEnabled && strings.HasPrefix(s.fingerprint, "redroid/redroid_") {
		return "", requested, "cbr"
	}
	if c == nil || c.Min > requested || c.Max < 100000 {
		return "", requested, "auto"
	}
	// These Android software encoders can accept CBR even when the probe denies it.
	if auto && mode != "vbr" && (c.CBR || c.Name == "OMX.google.h264.encoder" || c.Name == "c2.android.avc.encoder") {
		return c.Name, min(requested, c.Max), "cbr"
	}
	if !(mode == "cbr" && c.CBR || mode == "vbr" && c.VBR) {
		mode = "auto"
	}
	return c.Name, min(requested, c.Max), mode
}
