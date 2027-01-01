package main

import (
	"context"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRelayAndCancellation(t *testing.T) {
	dir, err := os.MkdirTemp("", "rdc-test-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "gate.sock")
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	deadline := time.Now().Add(5 * time.Second)
	l.SetDeadline(deadline)
	client, conn := net.Pipe()
	defer client.Close()
	client.SetDeadline(deadline)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go relay(ctx, conn, socket)
	gate, err := l.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Close()
	gate.SetDeadline(deadline)
	var msg [4]byte
	if _, err := client.Write([]byte("ping")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(gate, msg[:]); err != nil || string(msg[:]) != "ping" {
		t.Fatal(err, string(msg[:]))
	}
	if _, err := gate.Write([]byte("pong")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(client, msg[:]); err != nil || string(msg[:]) != "pong" {
		t.Fatal(err, string(msg[:]))
	}
	cancel()
	if _, err = client.Read(msg[:]); err != io.EOF {
		t.Fatal("relay remained open", err)
	}
	if err := heartbeat(dir); err != nil {
		t.Fatal(err)
	}
	if marker, err := os.Lstat(filepath.Join(dir, "active")); err != nil || !marker.Mode().IsRegular() {
		t.Fatal("adapter not detected", err)
	}
}
