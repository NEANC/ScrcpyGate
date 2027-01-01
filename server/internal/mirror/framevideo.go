package mirror

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"path/filepath"
	"sync"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/framebus"
)

// The initial session header is checked during startup and then consumed by
// the same raw H.264 reader as later in-band resolution changes.
type frameVideo struct {
	net.Conn
	reader *bufio.Reader
}

func (v *frameVideo) Read(b []byte) (int, error) { return v.reader.Read(b) }

func localInput(dir string) *frameInput {
	path := filepath.Join(dir, "input.sock")
	return &frameInput{dial: func() (net.Conn, error) { return framebus.Dial(path, inputDeadline) }}
}

// ForFrameBus constrains the active stream without modifying the saved preset.
func (o Options) ForFrameBus() Options {
	if o.Size <= 0 || o.Size > 1280 {
		o.Size = 1280
	}
	if o.FPS <= 0 || o.FPS > 30 {
		o.FPS = 30
	}
	if o.Bitrate <= 0 {
		o.Bitrate = 4_000_000
	}
	o.Mode, o.FrameBus, o.Adaptive, o.Auto = "raw", true, false, false
	return o
}

// startFrameVideo owns only the local video and input sockets. FBV1 accepts
// quality settings at connection time and a single keyframe command thereafter.
func startFrameVideo(parent context.Context, conn net.Conn, dir string, o Options) (*Source, error) {
	ctx, cancel := context.WithCancel(parent)
	var workers sync.WaitGroup
	workers.Go(func() { <-ctx.Done(); conn.Close() })
	stop := sync.OnceFunc(func() { cancel(); workers.Wait() })
	o = o.ForFrameBus()
	video := &frameVideo{conn, bufio.NewReader(conn)}
	if err := video.SetDeadline(time.Now().Add(4 * time.Second)); err != nil {
		stop()
		return nil, unavailable
	}
	if _, err := fmt.Fprintf(video, "FBV1 %d %d %d\n", o.Size, o.FPS, o.Bitrate); err != nil {
		stop()
		return nil, unavailable
	}
	header, err := video.reader.Peek(12)
	if err != nil || ctx.Err() != nil || video.SetDeadline(time.Time{}) != nil {
		stop()
		return nil, unavailable
	}
	w, h := be.Uint32(header[4:]), be.Uint32(header[8:])
	if be.Uint32(header) != 0x80000000 || w == 0 || h == 0 || w > 8192 || h > 8192 || uint64(w)*uint64(h) > 16<<20 {
		stop()
		return nil, invalidStream
	}
	src := &Source{Video: video, Options: o, Close: stop, Fallback: "framebus", input: localInput(dir), syncRequests: make(chan struct{}, 1)}
	workers.Go(func() { src.inputLoop(ctx) })
	workers.Go(func() { src.syncLoop(ctx) })
	return src, nil
}
