package device

import (
	"bufio"
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestADBHostProtocol exercises host, selected-device, shell, and cancellation flows against a local protocol peer.
func TestADBHostProtocol(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serveADBTestConn(conn)
		}
	}()

	client := &adbClient{serverAddr: listener.Addr().String()}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	out, err := client.run(ctx, "devices")
	if err != nil || out != "USB1\tdevice" {
		t.Fatalf("devices output %q, error %v", out, err)
	}
	out, err = client.run(ctx, "-s", "USB1", "get-state")
	if err != nil || out != "device" {
		t.Fatalf("state output %q, error %v", out, err)
	}
	out, err = client.run(ctx, "-s", "USB1", "shell", "getprop", "ro.build.fingerprint")
	if err != nil || out != "shell-ok" {
		t.Fatalf("shell output %q, error %v", out, err)
	}
	out, err = client.run(ctx, "-s", "USB1", "forward", "tcp:0", "localabstract:scrcpy")
	if err != nil || out != "4321" {
		t.Fatalf("forward output %q, error %v", out, err)
	}
	stream, err := client.exec(ctx, "USB1", "helper")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(stream)
	stream.Close()
	if err != nil || string(raw) != "binary\x00\n" {
		t.Fatalf("helper did not use raw exec: %q, %v", raw, err)
	}
	file := filepath.Join(t.TempDir(), "test.jar")
	if err := os.WriteFile(file, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	stalled, stop := context.WithTimeout(ctx, 100*time.Millisecond)
	defer stop()
	if err := client.push(stalled, "USB1", file, "/data/local/tmp/test.jar"); err != context.DeadlineExceeded || ctx.Err() != nil {
		t.Fatalf("stalled sync should close at its deadline: %v", err)
	}

	ctx, cancel = context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err = client.run(ctx, "-s", "USB1", "shell", "sleep", "30"); err == nil {
		t.Fatal("canceled shell returned without an error")
	}
}

// serveADBTestConn implements only the ADB host services used by the protocol test.
func serveADBTestConn(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(time.Second))
	r := bufio.NewReader(conn)
	service, err := readADBTestRequest(r)
	if err != nil {
		return
	}
	switch service {
	case "host:devices":
		_, _ = io.WriteString(conn, "OKAY")
		writeADBTestPayload(conn, "USB1\tdevice\n")
	case "host-serial:USB1:get-state":
		_, _ = io.WriteString(conn, "OKAY")
		writeADBTestPayload(conn, "device\n")
	case "host-serial:USB1:forward:norebind:tcp:0;localabstract:scrcpy":
		_, _ = io.WriteString(conn, "OKAYOKAY")
		writeADBTestPayload(conn, "4321")
	case "host:tport:serial:USB1":
		_, _ = io.WriteString(conn, "OKAY")
		_, _ = conn.Write(make([]byte, 8))
		service, err = readADBTestRequest(r)
		if err != nil {
			return
		}
		switch {
		case service == "exec:helper":
			_, _ = io.WriteString(conn, "OKAYbinary\x00\n")
		case service == "sync:":
			_, _ = io.WriteString(conn, "OKAY")
			_, _ = io.Copy(io.Discard, r)
		case strings.HasPrefix(service, "forward:norebind:"):
			_, _ = io.WriteString(conn, "OKAYOKAY")
			writeADBTestPayload(conn, "4321")
		case service == "get-state":
			_, _ = io.WriteString(conn, "OKAY")
			writeADBTestPayload(conn, "device\n")
		case strings.HasPrefix(service, "shell:"):
			_, _ = io.WriteString(conn, "OKAY")
			if strings.Contains(service, "sleep") {
				_, _ = io.Copy(io.Discard, r)
				return
			}
			_, _ = io.WriteString(conn, "shell-ok")
		}
	default:
		_, _ = io.WriteString(conn, "FAIL")
	}
}

// readADBTestRequest reads one four-digit hex length-prefixed ADB service.
func readADBTestRequest(r *bufio.Reader) (string, error) {
	header := make([]byte, 4)
	if _, err := io.ReadFull(r, header); err != nil {
		return "", err
	}
	n, err := hex.DecodeString(string(header))
	if err != nil {
		return "", err
	}
	length := int(n[0])<<8 | int(n[1])
	data := make([]byte, length)
	_, err = io.ReadFull(r, data)
	return string(data), err
}

// writeADBTestPayload writes one four-digit hex length-prefixed service response.
func writeADBTestPayload(w io.Writer, payload string) {
	_, _ = fmt.Fprintf(w, "%04x%s", len(payload), payload)
}

// TestADBServerAddress recognizes local and remote TCP socket forms.
func TestADBServerAddress(t *testing.T) {
	for _, test := range []struct {
		value string
		addr  string
		local bool
	}{
		{"", "localhost:5037", true},
		{"tcp:5037", "localhost:5037", true},
		{"tcp:localhost:5037", "localhost:5037", true},
		{"tcp:192.0.2.10:5037", "192.0.2.10:5037", false},
		{"tcp:[::1]:5037", "[::1]:5037", true},
	} {
		addr, local := adbServerAddress(test.value)
		if addr != test.addr || local != test.local {
			t.Fatalf("adbServerAddress(%q) = %q, %v", test.value, addr, local)
		}
	}
}
