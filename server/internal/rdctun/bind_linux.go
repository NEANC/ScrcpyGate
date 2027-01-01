package rdctun

import (
	"syscall"

	"golang.org/x/sys/unix"
)

func bindDevice(name string) func(string, string, syscall.RawConn) error {
	return func(_, _ string, c syscall.RawConn) error {
		var bindErr error
		if e := c.Control(func(fd uintptr) { bindErr = unix.BindToDevice(int(fd), name) }); e != nil {
			return e
		}
		return bindErr
	}
}
