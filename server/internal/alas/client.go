package alas

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const DefaultURL = "http://127.0.0.1:22267"
const allowedNetworks = "127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,::1/128,fc00::/7,fe80::/10"

var errTarget = errors.New("invalid ALAS target")

type Client struct {
	Base  string
	token string
}
type Payload = map[string]any

// Candidates normalizes bare hosts and the existing domain fallback ports.
func Candidates(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.ContainsAny(raw, "?#\\") {
		return nil
	}
	explicit := strings.Contains(raw, "://")
	if !explicit {
		raw = "http://" + raw
	}
	u, e := url.Parse(raw)
	if e != nil || u.Hostname() == "" || u.User != nil || u.Path != "" && u.Path != "/" || u.Scheme != "http" && u.Scheme != "https" || strings.Contains(u.Hostname(), "%") {
		return nil
	}
	host := strings.ToLower(u.Hostname())
	base := func(scheme, port string) string { return scheme + "://" + net.JoinHostPort(host, port) }
	if p := u.Port(); p != "" {
		n, e := strconv.Atoi(p)
		if e != nil || n < 1 || n > 65535 {
			return nil
		}
		return []string{base(u.Scheme, p)}
	}
	local := base(u.Scheme, "22267")
	if !strings.Contains(host, ".") || net.ParseIP(host) != nil {
		return []string{local}
	}
	if !explicit {
		return []string{base("http", "80"), base("https", "443"), local}
	}
	if u.Scheme == "https" {
		return []string{base("https", "443"), local}
	}
	return []string{base("http", "80"), local}
}

// NewClient keeps the credential private and bound to a normalized endpoint.
func NewClient(raw, token string) (Client, error) {
	candidates := Candidates(raw)
	if len(candidates) == 0 || len(token) > 512 || strings.IndexFunc(token, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		return Client{}, errTarget
	}
	return Client{candidates[0], token}, nil
}

// allowed validates every resolved address before opening a pinned connection.
func allowed(host string, ips []netip.Addr) bool {
	if len(ips) == 0 {
		return false
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	for _, s := range strings.Split(os.Getenv("ALAS_ALLOWED_HOSTS"), ",") {
		s = strings.Trim(strings.ToLower(strings.TrimSpace(s)), "[].")
		if host == s || strings.HasPrefix(s, "*.") && strings.HasSuffix(host, s[1:]) {
			return true
		}
	}
	raw := strings.TrimSpace(os.Getenv("ALAS_ALLOWED_CIDRS"))
	if raw == "" {
		raw = allowedNetworks
	}
	var networks []netip.Prefix
	for _, s := range strings.Split(raw, ",") {
		if strings.TrimSpace(s) == "" {
			continue
		}
		p, e := netip.ParsePrefix(strings.TrimSpace(s))
		if e != nil {
			return false
		}
		networks = append(networks, p)
	}
	for _, ip := range ips {
		if !slices.ContainsFunc(networks, func(p netip.Prefix) bool { return p.Contains(ip.Unmap()) }) {
			return false
		}
	}
	return true
}

// Transport pins both authentication probes to the same validated address, retaining the TLS hostname.
func (c Client) Transport(ctx context.Context) (*http.Transport, error) {
	u, e := url.Parse(c.Base)
	if e != nil || u.Hostname() == "" {
		return nil, errTarget
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	ips, e := net.DefaultResolver.LookupNetIP(ctx, "ip", u.Hostname())
	if e != nil {
		return nil, e
	}
	if !allowed(u.Hostname(), ips) {
		return nil, errTarget
	}
	return &http.Transport{DisableKeepAlives: true, DisableCompression: true, ResponseHeaderTimeout: 8 * time.Second, DialContext: pinnedDialer(u.Host, u.Port(), ips)}, nil
}

// pinnedDialer tries only validated DNS answers, then binds all subsequent requests to the first reachable IP.
func pinnedDialer(host, port string, ips []netip.Addr) func(context.Context, string, string) (net.Conn, error) {
	var mu sync.Mutex
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if host != address {
			return nil, errTarget
		}
		mu.Lock()
		defer mu.Unlock()
		ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		deadline, _ := ctx.Deadline()
		var err error
		for i, ip := range ips {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			dialer := net.Dialer{Timeout: time.Until(deadline) / time.Duration(len(ips)-i)}
			var conn net.Conn
			conn, err = dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if err == nil {
				ips = ips[i : i+1]
				return conn, nil
			}
		}
		return nil, err
	}
}

// Name accepts ALAS filenames without allowing a path or a template.
func Name(raw string) string {
	n := strings.TrimSuffix(strings.TrimSpace(raw), ".json")
	if n == "." || n == ".." || strings.HasPrefix(n, "template") || strings.ContainsAny(n, "/\\:*?\"<>|") || strings.IndexFunc(n, unicode.IsControl) >= 0 || utf8.RuneCountInString(n) > 120 {
		return ""
	}
	return n
}

// request does one bounded round trip without environment proxies or redirects.
func (c Client) request(ctx context.Context, tr *http.Transport, method, op string, params url.Values, data any) (Payload, int) {
	timeout := 3 * time.Second
	if method != "GET" || op == "config" {
		timeout = 8 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	endpoint := c.Base + "/api/gyre/" + op
	if len(params) > 0 {
		endpoint += "?" + params.Encode()
	}
	var body io.Reader
	if data != nil {
		b, e := json.Marshal(data)
		if e != nil {
			return nil, 400
		}
		body = bytes.NewReader(b)
	}
	req, e := http.NewRequestWithContext(ctx, method, endpoint, body)
	if e != nil {
		return nil, 400
	}
	if c.token != "" {
		req.Header.Set("X-Alas-Gyre-Token", c.token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, e := tr.RoundTrip(req)
	if e != nil {
		return nil, 502
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, resp.StatusCode
	}
	limit, e := strconv.ParseInt(os.Getenv("ALAS_UPSTREAM_RESPONSE_MAX_BYTES"), 10, 64)
	if e != nil {
		limit = 16 << 20
	}
	limit = max(64<<10, min(64<<20, limit))
	b, e := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if e != nil || int64(len(b)) > limit {
		return nil, 502
	}
	var result Payload
	decoder := json.NewDecoder(bytes.NewReader(b))
	decoder.UseNumber()
	if !json.Valid(b) || decoder.Decode(&result) != nil || result == nil {
		return nil, 502
	}
	return result, resp.StatusCode
}

// Probe only submits a credential after the endpoint has rejected anonymous access.
func (c Client) Probe(ctx context.Context, legacy bool) Payload {
	out := Payload{"base_url": c.Base, "ok": false, "token_configured": c.token != "", "state": "unreachable", "companion_version": Version()}
	tr, e := c.Transport(ctx)
	if e != nil {
		if errors.Is(e, errTarget) {
			out["state"] = "invalid_url"
		}
		return out
	}
	op := "health"
	anon := Client{Base: c.Base}
	data, status := anon.request(ctx, tr, "GET", op, nil, nil)
	if status == 404 && legacy {
		op = "status"
		data, status = anon.request(ctx, tr, "GET", op, nil, nil)
	}
	out["status_code"] = status
	switch {
	case data != nil:
		out["state"] = "unprotected"
	case status != 401 && status != 403:
		if status != 502 {
			out["state"] = "http_error"
		}
	case c.token == "":
		out["state"] = "token_missing"
	default:
		// A challenged endpoint has already received the credential. Never continue to a different port.
		out["state"] = "invalid_response"
		data, status = c.request(ctx, tr, "GET", op, nil, nil)
		out["status_code"] = status
		if status == 401 || status == 403 {
			out["state"] = "token_invalid"
			return out
		}
		if data == nil || op == "health" && (data["ok"] != true || data["overlay"] != true) || op == "status" && data["status"] == nil {
			return out
		}
		v, _ := data["version"].(string)
		if v == "" {
			v, _ = data["gyre_overlay_version"].(string)
		}
		out["runtime_version"] = v[:min(len(v), 40)]
		out["ok"] = true
		out["state"] = "connected"
	}
	return out
}

// Do restricts management operations to the known Runtime API.
func (c Client) Do(ctx context.Context, op, name, target string, data any) (Payload, int) {
	return c.Authorized(ctx, op, name, target, data, nil)
}

// Authorized rechecks delayed actions after DNS resolution and before writing to the Runtime.
func (c Client) Authorized(ctx context.Context, op, name, target string, data any, allowed func() bool) (Payload, int) {
	if c.token == "" {
		return nil, 400
	}
	params := url.Values{}
	if op != "configs" {
		if name == "" || Name(name) != name {
			return nil, 400
		}
		params.Set("config", name)
	}
	method := "GET"
	switch op {
	case "config":
		if data != nil {
			if target == "" || Name(target) != target {
				return nil, 400
			}
			params.Set("target", target)
			method = "PUT"
			data = Payload{"data": data}
		}
	case "config-fields":
		if data != nil {
			method = "PUT"
		}
	case "config-fields/validate":
		method = "POST"
	case "configs", "status":
	case "start", "stop", "restart":
		method = "POST"
	default:
		return nil, 400
	}
	tr, e := c.Transport(ctx)
	if e != nil {
		return nil, 502
	}
	if allowed != nil && !allowed() {
		return nil, 403
	}
	obj, status := c.request(ctx, tr, method, op, params, data)
	if obj != nil && obj["ok"] == false {
		return nil, 502
	}
	if v, ok := obj["config"].(string); ok && v != name && v != target {
		return nil, 502
	}
	return obj, status
}

// Catalog filters invalid and repeated remote filenames before displaying them.
func (c Client) Catalog(ctx context.Context) ([]string, bool) {
	out := []string{}
	data, _ := c.Do(ctx, "configs", "", "", nil)
	names, ok := data["configs"].([]any)
	seen := map[string]bool{}
	for _, v := range names {
		n, _ := v.(string)
		n = Name(n)
		if n != "" && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	return out, ok
}
