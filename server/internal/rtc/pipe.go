// Package rtc speaks the existing line-delimited signaling protocol to the separate Pion helpers.
package rtc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"io"
	"os/exec"
	"sync"
	"time"
)

type Message = map[string]any
type event struct {
	Type, ID, Stream, Peer, SDP string
	Port                        int
	Sent                        uint64
}
type pipe struct {
	cmd         *exec.Cmd
	stdin       io.WriteCloser
	stream      io.ReadWriteCloser
	streamClose sync.Once
	events      chan event
	done        chan struct{}
	mu          sync.Mutex
	writer      sync.Mutex
	pending     map[string]chan event
	streams     map[string]*Stream
	users       int
}

var unavailable = errors.New("WebRTC helper unavailable")

// launch starts a single stdout reader. No offer or token reaches a log.
func launch(binary string, args ...string) (*pipe, error) {
	cmd := exec.Command(binary, args...)
	in, e := cmd.StdinPipe()
	if e != nil {
		return nil, e
	}
	out, e := cmd.StdoutPipe()
	if e != nil {
		in.Close()
		return nil, e
	}
	if e = cmd.Start(); e != nil {
		in.Close()
		out.Close()
		return nil, e
	}
	p := &pipe{cmd: cmd, stdin: in, events: make(chan event, 8), done: make(chan struct{}), pending: map[string]chan event{}, streams: map[string]*Stream{}}
	go p.drain(out)
	return p, nil
}

// launchStream connects the existing signaling protocol to a full-duplex ADB shell stream.
func launchStream(stream io.ReadWriteCloser) *pipe {
	p := &pipe{stdin: stream, stream: stream, events: make(chan event, 8), done: make(chan struct{}), pending: map[string]chan event{}}
	go p.drain(stream)
	return p
}

// drain demultiplexes RPC responses, encoder hints and initial handshakes independently.
func (p *pipe) drain(out io.ReadCloser) {
	defer close(p.done)
	if p.cmd != nil {
		defer p.cmd.Wait()
	} else {
		defer p.closeStream()
	}
	scanner := bufio.NewScanner(out)
	scanner.Buffer(make([]byte, 4096), 256<<10)
	for scanner.Scan() {
		var ev event
		if json.Unmarshal(scanner.Bytes(), &ev) != nil {
			continue
		}
		p.mu.Lock()
		switch {
		case ev.Type == "egress":
			if s := p.streams[ev.Stream]; s != nil {
				s.sent, s.reported = ev.Sent, time.Now()
			}
		case ev.Type == "sync":
			if s := p.streams[ev.Stream]; s != nil {
				select {
				case s.Sync <- struct{}{}:
				default:
				}
			}
		case ev.ID != "":
			select {
			case p.pending[ev.ID] <- ev:
			default:
			}
		case ev.Type != "gap":
			select {
			case p.events <- ev:
			default:
			}
		}
		p.mu.Unlock()
	}
	if scanner.Err() != nil && p.cmd != nil {
		p.cmd.Process.Kill()
	}
}

// closeStream makes concurrent timeout and shutdown paths safe for the ADB transport.
func (p *pipe) closeStream() {
	p.streamClose.Do(func() { _ = p.stream.Close() })
}

// stop lets the process release its UDP mux on stdin EOF, bounding shutdown for a stalled agent.
func (p *pipe) stop() {
	if p.stream != nil {
		p.closeStream()
	} else {
		p.stdin.Close()
	}
	select {
	case <-p.done:
	case <-time.After(2 * time.Second):
		if p.cmd != nil {
			p.cmd.Process.Kill()
		} else {
			p.closeStream()
		}
		<-p.done
	}
}

// wait bounds startup as well as peer-specific negotiations.
func (p *pipe) wait(ctx context.Context, ch <-chan event, typ string, ttl time.Duration) (event, error) {
	timer := time.NewTimer(ttl)
	defer timer.Stop()
	select {
	case ev := <-ch:
		if ev.Type == typ {
			return ev, nil
		}
	case <-ctx.Done():
		return event{}, ctx.Err()
	case <-timer.C:
		return event{}, context.DeadlineExceeded
	case <-p.done:
	}
	return event{}, unavailable
}

// send serializes complete JSON documents even when several devices share stdin.
func (p *pipe) send(m Message) error {
	p.writer.Lock()
	defer p.writer.Unlock()
	done := time.AfterFunc(3*time.Second, func() {
		if p.cmd != nil {
			p.cmd.Process.Kill()
		} else {
			p.closeStream()
		}
	})
	defer done.Stop()
	return json.NewEncoder(p.stdin).Encode(m)
}

// request registers before writing, so immediate loopback answers cannot race the waiting goroutine.
func (p *pipe) request(ctx context.Context, m Message, kind string, ttl time.Duration) (event, error) {
	id := storage.Token(16)
	m["id"] = id
	ch := make(chan event, 1)
	p.mu.Lock()
	p.pending[id] = ch
	p.mu.Unlock()
	defer func() { p.mu.Lock(); delete(p.pending, id); p.mu.Unlock() }()
	if e := p.send(m); e != nil {
		return event{}, e
	}
	return p.wait(ctx, ch, kind, ttl)
}
