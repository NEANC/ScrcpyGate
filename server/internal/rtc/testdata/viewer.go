// Command viewer is a loopback-only Pion receiver, built by the integration test inside the existing rtc module.
package main

import (
	"encoding/json"
	"github.com/pion/webrtc/v4"
	"net"
	"os"
	"time"
)

// main offers a recv-only video track, waits for DTLS and requests one ICE restart.
func main() {
	var se webrtc.SettingEngine
	se.SetIncludeLoopbackCandidate(true)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	pc, e := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	if e != nil {
		panic(e)
	}
	defer pc.Close()
	if _, e = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); e != nil {
		panic(e)
	}
	ready := make(chan struct{}, 1)
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateConnected {
			select {
			case ready <- struct{}{}:
			default:
			}
		}
	})
	in, out := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for _, restart := range []bool{false, true} {
		offer, e := pc.CreateOffer(&webrtc.OfferOptions{ICERestart: restart})
		if e != nil {
			panic(e)
		}
		complete := webrtc.GatheringCompletePromise(pc)
		if pc.SetLocalDescription(offer) != nil {
			return
		}
		<-complete
		if out.Encode(pc.LocalDescription()) != nil {
			return
		}
		var answer webrtc.SessionDescription
		if in.Decode(&answer) != nil || pc.SetRemoteDescription(answer) != nil {
			return
		}
		if !restart {
			select {
			case <-ready:
			case <-time.After(8 * time.Second):
				return
			}
		}
	}
	out.Encode(map[string]string{"type": "done"})
	in.Decode(new(any))
}
