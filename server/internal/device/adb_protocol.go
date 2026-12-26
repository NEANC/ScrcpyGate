package device

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pgaskin/go-adb/adb"
	"github.com/pgaskin/go-adb/adb/adbhost"
	"github.com/pgaskin/go-adb/adb/adbproto"
	"github.com/pgaskin/go-adb/adblib/adbexec/v2"
	"github.com/pgaskin/go-adb/adblib/adbsync"
)

const adbOutputLimit = 1 << 20

type adbClient struct {
	path        string
	serverAddr  string
	localServer bool
	startMu     sync.Mutex
}

// adbServerAddress parses ADB_SERVER_SOCKET and identifies a local server that may be started.
func adbServerAddress(value string) (string, bool) {
	if value == "" {
		return adbhost.DefaultAddr, true
	}
	value = strings.TrimSpace(value)
	if strings.HasPrefix(value, "tcp:") {
		value = strings.TrimPrefix(value, "tcp:")
	}
	if _, err := strconv.ParseUint(value, 10, 16); err == nil {
		return net.JoinHostPort("localhost", value), true
	}
	host, port, err := net.SplitHostPort(value)
	if err != nil {
		if strings.Contains(value, ":") && !strings.HasPrefix(value, "[") {
			return value, false
		}
		host, port = value, "5037"
	}
	if host == "" {
		host = "localhost"
	}
	if port == "" {
		port = "5037"
	}
	addr := net.JoinHostPort(host, port)
	ip := net.ParseIP(strings.Trim(host, "[]"))
	local := strings.EqualFold(host, "localhost") || (ip != nil && ip.IsLoopback())
	return addr, local
}

// dialer returns a library transport to the configured ADB server.
func (c *adbClient) dialer() *adbhost.Dialer {
	return &adbhost.Dialer{
		Addr: c.serverAddr,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			d := new(net.Dialer)
			conn, err := d.DialContext(ctx, network, addr)
			if err == nil || !c.localServer {
				return conn, err
			}
			c.startMu.Lock()
			defer c.startMu.Unlock()
			conn, err = d.DialContext(ctx, network, addr)
			if err == nil {
				return conn, nil
			}
			cmd := exec.CommandContext(ctx, c.path, "start-server")
			cmd.Stdout = io.Discard
			cmd.Stderr = io.Discard
			if err := cmd.Run(); err != nil {
				return nil, err
			}
			return d.DialContext(ctx, network, addr)
		},
	}
}

// dial opens one selected-device service through the configured ADB server.
func (c *adbClient) dial(ctx context.Context, target, service string) (net.Conn, error) {
	if !Valid(target, "") {
		return nil, errADB
	}
	return adbhost.Server(c.dialer(), adbhost.Serial(target)).DialADB(ctx, service)
}

// run dispatches supported adb CLI forms through the ADB host protocol.
func (c *adbClient) run(ctx context.Context, args ...string) (string, error) {
	var target string
	if len(args) >= 2 && args[0] == "-s" {
		target, args = args[1], args[2:]
		if !Valid(target, "") {
			return "", errADB
		}
	}
	if len(args) == 0 {
		return "", errADB
	}
	host := c.dialer()
	switch args[0] {
	case "devices":
		if len(args) != 1 {
			break
		}
		devs, err := adbhost.Devices(ctx, host, false)
		if err != nil {
			return "", err
		}
		var out strings.Builder
		for _, dev := range devs {
			fmt.Fprintf(&out, "%s\t%s\n", dev.Serial, dev.State)
		}
		return strings.TrimRight(out.String(), "\n"), nil
	case "connect", "disconnect":
		if target != "" || len(args) != 2 || !Valid(args[1], "") {
			return "", errADB
		}
		return hostCommand(ctx, host, "host:"+args[0]+":"+args[1])
	case "get-state":
		if target == "" || len(args) != 1 {
			break
		}
		conn, err := adbhost.Server(host, adbhost.Serial(target)).DialADBHostTransport(ctx, "get-state")
		if err != nil {
			return "", err
		}
		return readADBHostPayload(ctx, conn)
	case "forward":
		if target == "" {
			break
		}
		return c.forward(ctx, target, args[1:])
	case "push":
		if target == "" || len(args) != 3 {
			break
		}
		if err := c.push(ctx, target, args[1], args[2]); err != nil {
			return "", err
		}
		return "", nil
	case "shell":
		if target == "" || len(args) < 2 {
			break
		}
		commandArgs := args[1:]
		for len(commandArgs) > 0 && (commandArgs[0] == "-T" || commandArgs[0] == "-x") {
			commandArgs = commandArgs[1:]
		}
		if len(commandArgs) == 0 {
			return "", errADB
		}
		command := commandArgs[0]
		if len(commandArgs) > 1 {
			command = adbexec.Quote(commandArgs...)
		}
		return c.shell(ctx, target, command)
	}
	return c.fallback(ctx, argsWithTarget(target, args)...)
}

// argsWithTarget builds the equivalent CLI arguments for an unsupported command.
func argsWithTarget(target string, args []string) []string {
	if target != "" {
		args = append([]string{"-s", target}, args...)
	}
	return args
}

// hostCommand reads a bounded ADB host service response.
func hostCommand(ctx context.Context, host *adbhost.Dialer, service string) (string, error) {
	conn, err := host.DialADBHost(ctx, service)
	if err != nil {
		return "", err
	}
	return readADBHostPayload(ctx, conn)
}

// readADBHostPayload reads a length-prefixed host service response.
func readADBHostPayload(ctx context.Context, conn net.Conn) (string, error) {
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	var header [4]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return "", err
	}
	length, err := hex.DecodeString(string(header[:]))
	if err != nil || len(length) != 2 {
		return "", errADB
	}
	n := int(length[0])<<8 | int(length[1])
	if n > adbOutputLimit {
		return "", errADB
	}
	data := make([]byte, n)
	_, err = io.ReadFull(conn, data)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil {
		return "", err
	}
	return strings.TrimRight(string(data), "\r\n"), nil
}

// readADBOutput copies at most one megabyte and closes the service on cancellation.
func readADBOutput(ctx context.Context, conn io.ReadCloser) (string, error) {
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	data, err := io.ReadAll(io.LimitReader(conn, adbOutputLimit+1))
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil {
		return "", err
	}
	if len(data) > adbOutputLimit {
		return "", errADB
	}
	return strings.TrimRight(string(data), "\r\n"), nil
}

// forward handles the forward mappings used by ScrcpyGate.
func (c *adbClient) forward(ctx context.Context, target string, args []string) (string, error) {
	d := adbhost.Server(c.dialer(), adbhost.Serial(target))
	if len(args) == 2 && args[0] == "--remove" {
		conn, err := d.DialADBHostTransport(ctx, "killforward:"+args[1])
		if err != nil {
			return "", err
		}
		conn.Close()
		return "", nil
	}
	if len(args) != 2 || !strings.Contains(args[0], ":") || !strings.Contains(args[1], ":") {
		return "", errADB
	}
	conn, err := d.DialADBHostTransport(ctx, "forward:norebind:"+args[0]+";"+args[1])
	if err != nil {
		return "", err
	}
	if err = adbproto.ReadOkayFail(conn); err != nil {
		conn.Close()
		return "", err
	}
	return readADBHostPayload(ctx, conn)
}

// push sends a local file with the ADB sync protocol.
func (c *adbClient) push(ctx context.Context, target, local, remote string) error {
	file, err := os.Open(local)
	if err != nil {
		return err
	}
	defer file.Close()
	d := adbhost.Server(c.dialer(), adbhost.Serial(target))
	client := &adbsync.Client{Server: d, MaxConns: 1}
	defer client.CloseIdleConnections()
	writer, err := client.Create(ctx, remote, 0644, time.Now())
	if err != nil {
		return err
	}
	stop := context.AfterFunc(ctx, func() { writer.Close() })
	_, copyErr := io.Copy(writer, file)
	closeErr := writer.Close()
	stop()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return errors.Join(copyErr, closeErr)
}

// shell runs a quoted command and interrupts it when ctx is canceled.
func (c *adbClient) shell(ctx context.Context, target, command string) (string, error) {
	conn, err := adb.Exec(ctx, adbhost.Server(c.dialer(), adbhost.Serial(target)), command)
	if err != nil {
		return "", err
	}
	return readADBOutput(ctx, conn)
}

// exec opens a shell v1 stream whose lifetime is controlled by the caller.
func (c *adbClient) exec(ctx context.Context, target, command string) (io.ReadWriteCloser, error) {
	if !Valid(target, "") || command == "" || strings.ContainsAny(command, "\x00\r\n") {
		return nil, errADB
	}
	return adb.Exec(ctx, adbhost.Server(c.dialer(), adbhost.Serial(target)), command)
}

// fallback runs unsupported adb commands through the configured adb executable.
func (c *adbClient) fallback(ctx context.Context, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, c.path, args...)
	cmd.WaitDelay = time.Second
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	if err = cmd.Start(); err != nil {
		return "", err
	}
	b, readErr := io.ReadAll(io.LimitReader(stdout, adbOutputLimit+1))
	if readErr != nil || len(b) > adbOutputLimit {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return "", errADB
	}
	if err = cmd.Wait(); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", errADB
	}
	return strings.TrimRight(string(b), "\r\n"), nil
}
