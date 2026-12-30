// Package framebus connects explicitly mapped devices to their local R16b sockets.
package framebus

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"image"
	"net"
	"os"
	"path"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
)

var errProtocol = errors.New("invalid FrameBus response")

// Directory never constructs a filesystem path from a browser supplied identifier.
func Directory(c *config.Config, address string) string {
	if runtime.GOOS != "linux" || c == nil {
		return ""
	}
	return mapping(c, address)
}

// VideoEnabled only selects a direct video source for an explicitly mapped local device.
func VideoEnabled(c *config.Config, address string) bool {
	return Directory(c, address) != "" && videoSelected(c, address)
}

func videoSelected(c *config.Config, address string) bool {
	var defaults []string
	listed := json.Unmarshal([]byte(c.String("FRAMEBUS_VIDEO_DEVICES", "[]")), &defaults) == nil && slices.Contains(defaults, address)
	return c.Bool("framebus_video", listed)
}

func mapping(c *config.Config, address string) string {
	raw := c.String("FRAMEBUS_DEVICES", "")
	if raw == "" || address == "" || address == "auto" {
		return ""
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	if !json.Valid([]byte(raw)) {
		return ""
	}
	if tok, e := dec.Token(); e != nil || tok != json.Delim('{') {
		return ""
	}
	seen, paths := map[string]bool{}, map[string]bool{}
	result := ""
	for dec.More() {
		k, e := dec.Token()
		key, ok := k.(string)
		var dir string
		if e != nil || !ok || key == "" || seen[key] || dec.Decode(&dir) != nil || !path.IsAbs(dir) || dir == "/" || path.Clean(dir) != dir || strings.ContainsRune(dir, 0) || paths[dir] {
			return ""
		}
		seen[key], paths[dir] = true, true
		if key == address {
			result = dir
		}
	}
	return result
}

// VideoReady checks the fixed socket without starting an encoder for an idle page.
// Dial still verifies the peer credentials before accepting video.
func VideoReady(dir string) bool {
	if dir == "" {
		return false
	}
	fi, err := os.Lstat(path.Join(dir, "video.sock"))
	return err == nil && fi.Mode()&os.ModeSocket != 0
}

// Dial is shared by the input, video and capture channels.
func Dial(name string, timeout time.Duration) (net.Conn, error) {
	conn, err := net.DialTimeout("unix", name, timeout)
	if err != nil {
		return nil, err
	}
	if err = checkPeer(conn.(*net.UnixConn)); err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

func header(b [56]byte) (int, int, uint32, error) {
	u := binary.BigEndian.Uint32
	w, h, f := u(b[4:]), u(b[8:]), u(b[20:])
	if string(b[:4]) != "FB02" || w == 0 || h == 0 || w > 8192 || h > 8192 || uint64(w)*uint64(h) > 16<<20 || u(b[12:]) != 3 || u(b[16:]) < w*4 || f & ^uint32(15) != 0 || f&2 != 0 && (f&4 == 0 || f&8 != 0) {
		return 0, 0, 0, errProtocol
	}
	return int(w), int(h), f, nil
}

// rgba copies the single packed RGB888 frame into an opaque PNG source.
func rgba(rgb []byte, w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for i, j := 0, 0; i < len(rgb); i, j = i+3, j+4 {
		img.Pix[j], img.Pix[j+1], img.Pix[j+2], img.Pix[j+3] = rgb[i], rgb[i+1], rgb[i+2], 255
	}
	return img
}
