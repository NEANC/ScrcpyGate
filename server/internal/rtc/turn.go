package rtc

import (
	"context"
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"io"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

var keyID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// TurnEnabled never requests relay credentials for a private or reserved client address.
func TurnEnabled(c *config.Config, address string) bool {
	ip, e := netip.ParseAddr(address)
	ip = ip.Unmap()
	if e != nil || !ip.IsGlobalUnicast() || ip.IsPrivate() || c.Bool("SCRCPYGATE_WS_ONLY", false) || !c.Bool("SG_RTC_ENABLED", true) {
		return false
	}
	for _, cidr := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "2001:db8::/32", "100::/64"} {
		if netip.MustParsePrefix(cidr).Contains(ip) {
			return false
		}
	}
	return TurnConfigured(c)
}

// TurnConfigured reports deployment readiness without returning any credential.
func TurnConfigured(c *config.Config) bool {
	return keyID.MatchString(os.Getenv("SG_TURN_KEY_ID")) && strings.TrimSpace(os.Getenv("SG_TURN_KEY_API_TOKEN")) != "" && slices.Contains([]string{"auto", "tls"}, c.String("SG_TURN_TRANSPORT", "auto"))
}

// RelayOnly requires every SDP candidate on either leg to be a relay.
func RelayOnly(sdp string) bool {
	if len(sdp) > 128<<10 {
		return false
	}
	found := false
	for line := range strings.SplitSeq(sdp, "\n") {
		if !strings.HasPrefix(line, "a=candidate:") {
			continue
		}
		f := strings.Fields(line)
		if len(f) < 8 || f[6] != "typ" || f[7] != "relay" {
			return false
		}
		found = true
	}
	return found
}

// allocation filters the response down to known TURN URLs and the two short-lived credential fields.
func allocation(ctx context.Context, client *http.Client, tls bool) (Message, error) {
	endpoint := "https://rtc.live.cloudflare.com/v1/turn/keys/" + os.Getenv("SG_TURN_KEY_ID") + "/credentials/generate-ice-servers"
	var body struct {
		Items json.RawMessage `json:"iceServers"`
	}
	for attempt := range 2 {
		req, e := http.NewRequestWithContext(ctx, "POST", endpoint, strings.NewReader(`{"ttl":14400}`))
		if e != nil {
			return nil, unavailable
		}
		req.Header.Set("Authorization", "Bearer "+os.Getenv("SG_TURN_KEY_API_TOKEN"))
		req.Header.Set("Content-Type", "application/json")
		res, e := client.Do(req)
		if e != nil {
			return nil, unavailable
		}
		if attempt == 0 && res.StatusCode >= 502 && res.StatusCode <= 504 && res.Header.Get("Retry-After") == "" {
			res.Body.Close()
			select {
			case <-ctx.Done():
				return nil, unavailable
			case <-time.After(200 * time.Millisecond):
				continue
			}
		}
		defer res.Body.Close()
		data, e := io.ReadAll(io.LimitReader(res.Body, 65537))
		if e != nil || len(data) > 65536 || res.StatusCode/100 != 2 || json.Unmarshal(data, &body) != nil {
			return nil, unavailable
		}
		break
	}
	type entry struct {
		URLs                 json.RawMessage
		Username, Credential string
	}
	var rows []entry
	if json.Unmarshal(body.Items, &rows) != nil {
		var item entry
		if json.Unmarshal(body.Items, &item) != nil {
			return nil, unavailable
		}
		rows = []entry{item}
	}
	allowed := []string{"turn:turn.cloudflare.com:3478?transport=udp", "turn:turn.cloudflare.com:443?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"}
	if tls {
		allowed = allowed[2:]
	}
	for _, v := range rows {
		if v.Username == "" || v.Credential == "" || len(v.Username) > 2048 || len(v.Credential) > 2048 {
			continue
		}
		var urls, selected []string
		if json.Unmarshal(v.URLs, &urls) != nil {
			var one string
			if json.Unmarshal(v.URLs, &one) != nil {
				continue
			}
			urls = []string{one}
		}
		for _, address := range allowed {
			if slices.Contains(urls, address) {
				selected = append(selected, address)
			}
		}
		if len(selected) > 0 {
			return Message{"urls": selected, "username": v.Username, "credential": v.Credential}, nil
		}
	}
	return nil, unavailable
}

// issue obtains independent browser and gateway credentials within the same deadline.
func issue(ctx context.Context, c *config.Config, tr http.RoundTripper) (Message, Message, error) {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 4 * time.Second, Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var result [2]Message
	var wg sync.WaitGroup
	for i := range result {
		wg.Go(func() {
			v, e := allocation(ctx, client, c.String("SG_TURN_TRANSPORT", "auto") == "tls")
			if e != nil {
				cancel()
				return
			}
			result[i] = v
		})
	}
	wg.Wait()
	if result[0] == nil || result[1] == nil || result[0]["username"] == result[1]["username"] && result[0]["credential"] == result[1]["credential"] {
		return nil, nil, unavailable
	}
	return result[0], result[1], nil
}

// Allocate is reached only on explicit browser relay selection for a viewer with access to the device.
func Allocate(ctx context.Context, c *config.Config, ip string) (Message, Message, error) {
	if !TurnEnabled(c, ip) {
		return nil, nil, unavailable
	}
	tr := &http.Transport{DisableKeepAlives: true}
	return issue(ctx, c, tr)
}
