// Package device owns ADB transport and device state.
package device

import (
	"context"
	"errors"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

type ADB struct {
	Path string
	Run  func(context.Context, ...string) (string, error)
	Dial func(context.Context, string, string) (net.Conn, error)
	Exec func(context.Context, string, string) (io.ReadWriteCloser, error)
}

var errADB = errors.New("ADB unavailable")

// Valid checks a USB serial or TCP target before passing it as one ADB argument.
func Valid(address, name string) bool {
	if address == "" || strings.HasPrefix(address, "-") || utf8.RuneCountInString(address) > 128 || utf8.RuneCountInString(name) > 64 || strings.IndexFunc(name, unicode.IsControl) >= 0 || strings.IndexFunc(address, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
		return false
	}
	if !strings.Contains(address, ":") {
		return !strings.Contains(address, ".")
	}
	if net.ParseIP(address) != nil {
		return true
	}
	host, port, e := net.SplitHostPort(address)
	if e != nil || host == "" {
		return false
	}
	n, e := strconv.ParseUint(port, 10, 16)
	return e == nil && n > 0
}

// newADB prefers the deployment override and then the system or bundled binary.
func newADB(c *config.Config, root string) ADB {
	path := c.String("ADB_PATH", "")
	if path == "" {
		path, _ = exec.LookPath("adb")
	}
	if path == "" {
		name := "adb"
		if runtime.GOOS == "windows" {
			name += ".exe"
		}
		path = filepath.Join(root, "adb", runtime.GOOS, name)
	}
	serverAddr, localServer := adbServerAddress(c.String("ADB_SERVER_SOCKET", os.Getenv("ADB_SERVER_SOCKET")))
	client := &adbClient{path: path, serverAddr: serverAddr, localServer: localServer}
	a := ADB{Path: path}
	a.Run = func(ctx context.Context, args ...string) (string, error) {
		return client.run(ctx, args...)
	}
	a.Dial = func(ctx context.Context, target, socket string) (net.Conn, error) {
		if !Valid(target, "") || socket == "" || strings.ContainsAny(socket, "\x00\r\n") {
			return nil, errADB
		}
		return client.dial(ctx, target, "localabstract:"+socket)
	}
	a.Exec = func(ctx context.Context, target, command string) (io.ReadWriteCloser, error) {
		if !Valid(target, "") || command == "" || strings.ContainsAny(command, "\x00\r\n") {
			return nil, errADB
		}
		return client.exec(ctx, target, command)
	}
	return a
}

// Command executes a bounded command against one explicitly selected device.
func (a ADB) Command(ctx context.Context, target string, timeout time.Duration, args ...string) (string, error) {
	if target != "" {
		args = append([]string{"-s", target}, args...)
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return a.Run(ctx, args...)
}

// Disconnect removes a specific network target without disturbing USB devices.
func (a ADB) Disconnect(ctx context.Context, target string) error {
	if _, _, e := net.SplitHostPort(target); e != nil || !Valid(target, "") {
		return errADB
	}
	_, e := a.Command(ctx, "", 5*time.Second, "disconnect", target)
	return e
}

// Forward lets adb allocate a free local port and returns an idempotent, scoped cleanup.
func (a ADB) Forward(ctx context.Context, target, socket string) (int, func(), error) {
	out, e := a.Command(ctx, target, 5*time.Second, "forward", "tcp:0", "localabstract:"+socket)
	if e != nil {
		return 0, nil, e
	}
	port, e := strconv.Atoi(out)
	if e != nil || port <= 0 || port > 65535 {
		return 0, nil, errADB
	}
	local := fmt.Sprintf("tcp:%d", port)
	return port, sync.OnceFunc(func() {
		for range 3 {
			if _, e := a.Command(context.Background(), target, 2*time.Second, "forward", "--remove", local); e == nil {
				return
			}
		}
	}), nil
}
