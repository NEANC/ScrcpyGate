package rtc

import (
	"context"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
)

type allocationMock struct{ count atomic.Int32 }

// RoundTrip issues isolated local credentials without contacting a TURN provider.
func (m *allocationMock) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Host != "rtc.live.cloudflare.com" || req.Header.Get("Authorization") != "Bearer test-only" {
		return nil, unavailable
	}
	n := m.count.Add(1)
	raw := fmt.Sprintf(`{"iceServers":[{"urls":["turn:other.test","turn:turn.cloudflare.com:3478?transport=udp","turns:turn.cloudflare.com:443?transport=tcp"],"username":"temp-%d","credential":"demo"}]}`, n)
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(raw))}, nil
}

// TestRelay isolates the two credential sets and disallows mixed direct/relay candidates.
func TestRelay(t *testing.T) {
	t.Setenv("SG_TURN_KEY_ID", "example")
	t.Setenv("SG_TURN_KEY_API_TOKEN", "test-only")
	t.Setenv("SG_TURN_TRANSPORT", "tls")
	c, e := config.Load()
	if e != nil {
		t.Fatal(e)
	}
	if TurnEnabled(c, "127.0.0.1") || TurnEnabled(c, "192.168.10.1") || !TurnEnabled(c, "8.8.8.8") {
		t.Fatal("origin")
	}
	tx := &allocationMock{}
	a, b, e := issue(context.Background(), c, tx)
	if e != nil || tx.count.Load() != 2 || a["username"] == b["username"] || len(a["urls"].([]string)) != 1 || !strings.HasPrefix(a["urls"].([]string)[0], "turns:") {
		t.Fatal(e, a, b)
	}
	sdp := "a=candidate:1 1 udp 42 203.0.113.1 3478 typ relay\r\n"
	if !RelayOnly(sdp) || RelayOnly(sdp+"a=candidate:2 1 udp 42 10.0.0.1 8818 typ host\r\n") || RelayOnly("") {
		t.Fatal("relay filtering")
	}
}
