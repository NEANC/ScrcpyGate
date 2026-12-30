// ScrcpyGate's optional device-to-browser bridge. Pion owns ICE, DTLS and SRTP.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

type message struct {
	Stream     string `json:"stream,omitempty"`
	Token      string `json:"token,omitempty"`
	LAN        string `json:"lan,omitempty"`
	Public     string `json:"public,omitempty"`
	PublicPort int    `json:"public_port,omitempty"`
	Type       string `json:"type"`
	ID         string `json:"id,omitempty"`
	Peer       string `json:"peer,omitempty"`
	SDP        string `json:"sdp,omitempty"`
	Error      string `json:"error,omitempty"`
	Port       int    `json:"port,omitempty"`
	Trace      bool   `json:"trace,omitempty"`
	Sent       uint64 `json:"sent,omitempty"`
}

var outputMu sync.Mutex

func emit(m message) {
	outputMu.Lock()
	defer outputMu.Unlock()
	_ = json.NewEncoder(os.Stdout).Encode(m)
}

func main() {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var err error
	if len(os.Args) == 3 && os.Args[1] == "device" {
		err = runDevice(ctx, cancel, os.Args[2])
	} else if len(os.Args) == 2 && os.Args[1] == "gateway" {
		err = runGateway(ctx)
	} else {
		err = errors.New("expected gateway or device SCID")
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		emit(message{Type: "fatal", Error: err.Error()})
		os.Exit(1)
	}
}

func messages(ctx context.Context) <-chan message {
	ch := make(chan message)
	go func() {
		defer close(ch)
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 4096), 256*1024)
		for scanner.Scan() {
			var m message
			if err := json.Unmarshal(scanner.Bytes(), &m); err != nil {
				emit(message{Type: "error", Error: "invalid signaling message"})
				continue
			}
			select {
			case ch <- m:
			case <-ctx.Done():
				return
			}
		}
	}()
	return ch
}

// peer creates the device or viewer connection with the gateway ICE configuration.
func peer(upstream bool, mux ice.UDPMux) (*webrtc.PeerConnection, error) {
	var se webrtc.SettingEngine
	if mux != nil {
		se.SetICEUDPMux(mux)
	}
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetIncludeLoopbackCandidate(os.Getenv("SG_RTC_LOOPBACK") == "1")
	se.SetICETimeouts(5*time.Second, 12*time.Second, time.Second)
	if ips := splitSet(os.Getenv("SG_RTC_IPS")); len(ips) > 0 {
		se.SetIPFilter(func(ip net.IP) bool { return ips[ip.String()] })
	}
	if names := splitSet(os.Getenv("SG_RTC_INTERFACES")); len(names) > 0 {
		se.SetInterfaceFilter(func(name string) bool { return names[name] })
	}
	var iceServers []webrtc.ICEServer
	if raw := os.Getenv("SG_RTC_ICE_JSON"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &iceServers); err != nil {
			return nil, fmt.Errorf("ICE configuration: %w", err)
		}
	}
	// A device behind LAN NAT may only be reachable via a validated
	// peer-reflexive pair. Do not defer its nomination on the direct link.
	if upstream && len(iceServers) == 0 {
		se.SetPrflxAcceptanceMinWait(0)
	}
	return webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{ICEServers: iceServers})
}

// description gathers the complete SDP before advertising LAN and mapped candidates.
func description(ctx context.Context, pc *webrtc.PeerConnection, offer bool) (string, error) {
	var d webrtc.SessionDescription
	var err error
	if offer {
		d, err = pc.CreateOffer(nil)
	} else {
		d, err = pc.CreateAnswer(nil)
	}
	if err != nil {
		return "", err
	}
	complete := webrtc.GatheringCompletePromise(pc)
	if err = pc.SetLocalDescription(d); err != nil {
		return "", err
	}
	select {
	case <-complete:
		return pc.LocalDescription().SDP, nil
	case <-ctx.Done():
		return "", ctx.Err()
	case <-time.After(8 * time.Second):
		return "", errors.New("ICE gathering timed out")
	}
}

// Optional diagnostic events contain only the media timestamp and local
// intervals. Never compare the monotonic clock of one host to the other.
type gapMeter struct {
	last          time.Time
	previous      uint32
	previousWrite time.Duration
	lost          uint64
}

func (g *gapMeter) observe(stage string, ts uint32, at time.Time, write time.Duration, lost uint64) {
	gap := at.Sub(g.last)
	if !g.last.IsZero() && (gap >= 90*time.Millisecond || write >= 30*time.Millisecond || lost != g.lost) {
		outputMu.Lock()
		_ = json.NewEncoder(os.Stdout).Encode(struct {
			Type                        string `json:"type"`
			Stage                       string `json:"stage"`
			Prev, RTP                   uint32
			GapUs, WriteUs, PrevWriteUs int64
			Lost                        uint64
		}{"gap", stage, g.previous, ts, gap.Microseconds(), write.Microseconds(), g.previousWrite.Microseconds(), lost - g.lost})
		outputMu.Unlock()
	}
	g.last, g.previous, g.previousWrite, g.lost = at, ts, write, lost
}
