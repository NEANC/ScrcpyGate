package api

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rdctun"
)

func (c *rdsClient) externalEndpoint() (rdctun.Endpoint, bool) {
	if c.rdcDir == "" {
		ep, found := rdctun.Active(os.Getenv("SG_RDC_INTERFACE"))
		return ep, found && (ep.Name == "" || rdctun.Running("/proc"))
	}
	var ep rdctun.Endpoint
	if !rdctun.PrivateDir(c.rdcDir) {
		return ep, false
	}
	marker, err := os.Lstat(filepath.Join(c.rdcDir, "active"))
	if err != nil || !marker.Mode().IsRegular() {
		return ep, false
	}
	age := time.Since(marker.ModTime())
	return ep, age >= 0 && age < 8*time.Second
}

// Recheck the inode before cleanup. Go's default Unix listener unlinks the
// pathname on close even when another file has replaced the original socket.
func removeRDCSocket(path string, original os.FileInfo) {
	if current, err := os.Lstat(path); err == nil && current.Mode()&os.ModeSocket != 0 && os.SameFile(current, original) {
		os.Remove(path)
	}
}

func (c *rdsClient) externalListener(ep rdctun.Endpoint) (net.Listener, func(), error) {
	if c.rdcDir == "" {
		l, err := ep.Listen()
		return l, func() {}, err
	}
	path := filepath.Join(c.rdcDir, "gate.sock")
	if prior, err := os.Lstat(path); err == nil {
		if prior.Mode()&os.ModeSocket == 0 {
			return nil, nil, os.ErrExist
		}
		conn, err := net.DialTimeout("unix", path, 200*time.Millisecond)
		if err == nil {
			conn.Close()
			return nil, nil, os.ErrExist
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, nil, err
		}
		removeRDCSocket(path, prior)
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, nil, err
	}
	l.SetUnlinkOnClose(false)
	info, err := os.Lstat(path)
	if err != nil {
		l.Close()
		return nil, nil, err
	}
	cleanup := func() { removeRDCSocket(path, info) }
	if runtime.GOOS != "windows" {
		if err := os.Chmod(path, 0660); err != nil {
			l.Close()
			cleanup()
			return nil, nil, err
		}
	}
	return l, cleanup, nil
}

// A missing external service suspends only the data listener. Never launch the
// bundled client, even if this installation still has a usable internal key.
func (s *Server) startExternalRDS() {
	c := &s.rds
	ctx, cancel := context.WithCancel(context.Background())
	worker := &rdsWorker{cancel: cancel, done: make(chan struct{})}
	c.worker = worker
	var current rdctun.Endpoint
	var running context.Context
	var stop func()
	update := func() {
		endpoint, available := c.externalEndpoint()
		if stop != nil {
			if available && running.Err() == nil && current == endpoint {
				return
			}
			stop()
			stop = nil
		}
		if !available {
			c.status.Store(&rdsStatus{State: "waiting", Message: "正在等待 RDC 虚拟网卡。多小组时请指定 SG_RDC_INTERFACE。"})
			return
		}
		current = endpoint
		listener, cleanup, err := c.externalListener(endpoint)
		if err != nil {
			c.failure("无法启动外部 RDC 入口，请检查端口或套接字权限。")
			return
		}
		var end context.CancelFunc
		running, end = context.WithCancel(ctx)
		srv := s.rdsHTTP(running, listener, end)
		stop = func() {
			end()
			srv.Close()
			listener.Close()
			cleanup()
		}
		c.status.Store(&rdsStatus{State: "external", Message: "已启用系统 RDC 入口，组网状态请在 RDC 中查看。"})
	}
	update()
	go func() {
		defer close(worker.done)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				if stop != nil {
					stop()
				}
				return
			case <-ticker.C:
				update()
			}
		}
	}()
}
