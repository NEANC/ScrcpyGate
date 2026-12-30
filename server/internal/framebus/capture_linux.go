package framebus

import (
	"errors"
	"image"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

func checkPeer(c *net.UnixConn) error {
	raw, err := c.SyscallConn()
	if err != nil {
		return err
	}
	var peer *unix.Ucred
	var sockErr error
	if err = raw.Control(func(fd uintptr) { peer, sockErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED) }); err != nil {
		return err
	}
	if sockErr != nil {
		return sockErr
	}
	if peer.Uid != 0 {
		return errors.New("untrusted FrameBus peer")
	}
	return nil
}

// Receive exactly the marker byte: an ordinary read can discard the attached descriptor.
func slot(c *net.UnixConn, marker byte) (*os.File, error) {
	var b [1]byte
	oob := make([]byte, unix.CmsgSpace(4))
	n, m, flags, _, err := c.ReadMsgUnix(b[:], oob)
	if err != nil {
		return nil, err
	}
	messages, err := unix.ParseSocketControlMessage(oob[:m])
	if err != nil {
		return nil, err
	}
	var fds []int
	for _, msg := range messages {
		rights, e := unix.ParseUnixRights(&msg)
		if e != nil {
			err = e
			continue
		}
		fds = append(fds, rights...)
	}
	if err != nil || len(fds) != 1 || n != 1 || b[0] != marker || flags&unix.MSG_CTRUNC != 0 {
		for _, fd := range fds {
			unix.Close(fd)
		}
		return nil, errProtocol
	}
	fd := fds[0]
	f := os.NewFile(uintptr(fd), "FrameBus")
	const required = unix.F_SEAL_SEAL | unix.F_SEAL_SHRINK | unix.F_SEAL_GROW | unix.F_SEAL_FUTURE_WRITE
	seals, err := unix.FcntlInt(f.Fd(), unix.F_GET_SEALS, 0)
	st, statErr := f.Stat()
	if err != nil || seals&required != required || statErr != nil || st.Size() <= 0 || st.Size() > 64<<20 || st.Size()%4 != 0 {
		f.Close()
		return nil, errProtocol
	}
	return f, nil
}

// Capture uses a separate short-lived FB02 session for each on-demand screenshot.
func Capture(dir string) (*image.RGBA, error) {
	conn, err := Dial(filepath.Join(dir, "capture.sock"), 300*time.Millisecond)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	c := conn.(*net.UnixConn)
	if err = c.SetDeadline(time.Now().Add(3 * time.Second)); err != nil {
		return nil, err
	}
	f, err := slot(c, 1)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if _, err = c.Write([]byte{4}); err != nil {
		return nil, err
	}
	var b [56]byte
	if _, err = io.ReadFull(c, b[:]); err != nil {
		return nil, err
	}
	w, h, flags, err := header(b)
	if err != nil {
		return nil, err
	}
	if flags&4 != 0 {
		f, err = slot(c, 2)
		if err != nil {
			return nil, err
		}
		defer f.Close()
	}
	st, err := f.Stat()
	if err != nil || st.Size() < int64(w*h*3) {
		return nil, errProtocol
	}
	rgb := make([]byte, w*h*3)
	if _, err = f.ReadAt(rgb, 0); err != nil {
		return nil, err
	}
	if _, err = c.Write([]byte{5, 0}); err != nil {
		return nil, err
	}
	return rgba(rgb, w, h), nil
}
