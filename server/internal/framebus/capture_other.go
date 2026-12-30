//go:build !linux

package framebus

import (
	"errors"
	"image"
	"net"
)

var errUnsupported = errors.New("FrameBus requires Linux")

func checkPeer(*net.UnixConn) error       { return errUnsupported }
func Capture(string) (*image.RGBA, error) { return nil, errUnsupported }
