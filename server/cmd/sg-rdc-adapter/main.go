// On a Linux Docker host, bridge one RDC TUN to the Gate-only Unix socket.
// No Docker socket, network administration, system RPC or RDC keys are used.
package main

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rdctun"
)

func relay(ctx context.Context, conn net.Conn, socket string) {
	defer conn.Close()
	peer, e := net.DialTimeout("unix", socket, time.Second)
	if e != nil {
		return
	}
	defer peer.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close(); peer.Close() })
	defer stop()
	go func() { io.Copy(peer, conn); peer.Close() }()
	io.Copy(conn, peer)
}

func serve(ctx context.Context, l net.Listener, socket string) {
	slots := make(chan struct{}, 128)
	for {
		conn, e := l.Accept()
		if e != nil {
			return
		}
		select {
		case slots <- struct{}{}:
			go func() { defer func() { <-slots }(); relay(ctx, conn, socket) }()
		default:
			conn.Close()
		}
	}
}

func heartbeat(dir string) error {
	f, e := os.CreateTemp(dir, ".active-")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	if e = f.Close(); e != nil {
		return e
	}
	return os.Rename(f.Name(), filepath.Join(dir, "active"))
}

func run(ctx context.Context, dir, iface string) error {
	if !rdctun.PrivateDir(dir) {
		return errors.New("SG_RDC_DIR must be a private directory")
	}
	marker := filepath.Join(dir, "active")
	socket := filepath.Join(dir, "gate.sock")
	var current rdctun.Endpoint
	var stop func()
	defer func() {
		if stop != nil {
			stop()
		}
	}()
	defer os.Remove(marker)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		ep, ok := rdctun.Active(iface)
		socketInfo, err := os.Lstat(socket)
		active := ok && err == nil && socketInfo.Mode()&os.ModeSocket != 0
		if stop != nil && (current != ep || !active) {
			stop()
			stop = nil
		}
		if ok {
			if active && stop == nil {
				l, err := ep.Listen()
				if err != nil {
					return err
				}
				current = ep
				session, cancel := context.WithCancel(ctx)
				stop = func() { cancel(); l.Close() }
				go serve(session, l, socket)
			}
			if err := heartbeat(dir); err != nil {
				return err
			}
		} else {
			os.Remove(marker)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
	}
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if run(ctx, os.Getenv("SG_RDC_DIR"), os.Getenv("SG_RDC_INTERFACE")) != nil {
		os.Stderr.WriteString("无法启动 RDC 适配器，请检查目录权限、虚拟网卡和专用端口\n")
		os.Exit(1)
	}
}
