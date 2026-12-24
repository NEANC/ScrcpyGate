package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"syscall"
	"time"
)

// requestHelper verifies the local peer before forwarding one setup ticket.
func requestHelper(ctx context.Context, action, ticket string) M {
	var stat syscall.Stat_t
	if syscall.Stat("/proc/self/ns/mnt", &stat) != nil {
		return nil
	}
	addr := fmt.Sprintf("@scrcpygate-runtime-%d-%d", os.Getuid(), stat.Ino)
	conn, e := (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "unix", addr)
	if e != nil {
		return nil
	}
	defer conn.Close()
	raw, e := conn.(*net.UnixConn).SyscallConn()
	if e != nil {
		return nil
	}
	verified := false
	if raw.Control(func(fd uintptr) {
		cred, e := syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
		verified = e == nil && int(cred.Uid) == os.Getuid()
	}) != nil || !verified {
		return nil
	}
	limit := 20 * time.Second
	if action == "start" || action == "install" {
		limit = 100 * time.Second
	}
	conn.SetDeadline(time.Now().Add(limit))
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	var reply M
	if json.NewEncoder(conn).Encode(M{"action": action, "ticket": ticket}) != nil || json.NewDecoder(io.LimitReader(conn, 8192)).Decode(&reply) != nil {
		return M{"state": "interrupted"}
	}
	return reply
}
