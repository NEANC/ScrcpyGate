//go:build !linux

package rdctun

import (
	"errors"
	"syscall"
)

func bindDevice(name string) func(string, string, syscall.RawConn) error {
	return func(_, _ string, c syscall.RawConn) error { return errors.New("RDC TUN adapter requires Linux") }
}
