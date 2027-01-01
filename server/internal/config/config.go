// Package config resolves the same runtime settings as the browser settings editor.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"go.yaml.in/yaml/v3"
	"io"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
)

type Config struct {
	file    map[string]string
	sources map[string]string
	saved   atomic.Pointer[map[string]any]
}

// Load flattens the six supported groups without allowing credentials in runtime YAML.
func Load() (*Config, error) {
	c := &Config{file: map[string]string{}, sources: map[string]string{}}
	if c.Bool("SCRCPYGATE_COMPOSE_DEFAULTS", false) {
		c.file["VIDEO_QUEUE_SOFT_LIMIT"] = "0"
		c.sources["VIDEO_QUEUE_SOFT_LIMIT"] = "compose"
		c.file["MAX_VIDEO_CONNECTIONS_PER_USER"] = "4"
		c.sources["MAX_VIDEO_CONNECTIONS_PER_USER"] = "compose"
		if public := c.String("PUBLIC_BASE_URL", ""); public != "" {
			if u, err := url.Parse(public); err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && rtcAddress(u.Hostname(), true) {
				c.file["SG_RTC_PUBLIC_HOST"] = u.Hostname()
				c.sources["SG_RTC_PUBLIC_HOST"] = "compose"
			}
			c.file["TRUST_PROXY"] = "true"
			if route, err := os.ReadFile("/proc/net/route"); err == nil {
				if ip := bridgeGateway(string(route)); ip != "" {
					c.file["TRUSTED_PROXY_IPS"] = ip
				}
			}
		}
		// Only deployment addresses identify the host. The container gateway and viewer IP do not.
		for _, host := range []string{environment("WEB_SCRCPY_BIND"), c.file["SG_RTC_PUBLIC_HOST"]} {
			if ip, err := netip.ParseAddr(host); err == nil && ip.Is4() && ip.IsPrivate() {
				c.file["SG_RTC_LAN_IP"] = host
				c.sources["SG_RTC_LAN_IP"] = "compose"
				break
			}
		}
	}
	path := os.Getenv("SCRCPYGATE_CONFIG_FILE")
	if path == "" {
		return c, nil
	}
	f, e := os.Open(path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	b, e := io.ReadAll(io.LimitReader(f, 65537))
	if e != nil {
		return nil, e
	}
	if len(b) > 65536 {
		return nil, errors.New("runtime YAML exceeds 64 KiB")
	}
	var groups map[string]map[string]string
	if yaml.Unmarshal(b, &groups) != nil || groups == nil {
		return nil, errors.New("invalid runtime YAML")
	}
	for group, m := range groups {
		names, ok := fields[group]
		if !ok || m == nil {
			return nil, fmt.Errorf("invalid configuration group %q", group)
		}
		for k, v := range m {
			if !names[k] {
				return nil, fmt.Errorf("invalid setting %q", k)
			}
			c.file[k] = v
			c.sources[k] = "yaml"
		}
	}
	return c, nil
}

// bridgeGateway trusts only the host end of the Docker bridge, not sibling containers.
func bridgeGateway(routes string) string {
	for line := range strings.Lines(routes) {
		cols := strings.Fields(line)
		if len(cols) < 4 || cols[1] != "00000000" {
			continue
		}
		// Linux renders the route in native byte order on the supported amd64 and arm64 images.
		n, err := strconv.ParseUint(cols[2], 16, 32)
		if err == nil && n != 0 {
			return netip.AddrFrom4([4]byte{byte(n), byte(n >> 8), byte(n >> 16), byte(n >> 24)}).String()
		}
	}
	return ""
}

// Apply publishes an immutable runtime_options_v1 snapshot to concurrent readers.
func (c *Config) Apply(raw []byte) error {
	var m map[string]any
	if e := json.Unmarshal(raw, &m); e != nil {
		return e
	}
	c.saved.Store(&m)
	return nil
}

// environment returns a deployment value with surrounding whitespace removed.
func environment(key string) string {
	return strings.TrimSpace(os.Getenv(key))
}

// String resolves runtime overrides, deployment environment, YAML, then defaults.
func (c *Config) String(key, fallback string) string {
	if saved := c.saved.Load(); saved != nil {
		if v, ok := (*saved)[key]; ok {
			return fmt.Sprint(v)
		}
	}
	if v := environment(key); v != "" {
		return v
	}
	if v, ok := c.file[key]; ok {
		return v
	}
	return fallback
}

// Encoder applies the device-specific encoder keys without lowering deployment-wide limits.
func (c *Config) Encoder(raw string) *Config {
	var local map[string]any
	if json.Unmarshal([]byte(raw), &local) != nil || len(local) == 0 {
		return c
	}
	values := map[string]any{}
	if saved := c.saved.Load(); saved != nil {
		for k, v := range *saved {
			values[k] = v
		}
	}
	for key, v := range local {
		if key == "framebus_video" {
			if enabled, ok := v.(bool); ok {
				values[key] = enabled
			}
		} else if key == "webrtc" || fields["encoder"][key] {
			values[key] = v
		}
	}
	copy := &Config{file: c.file, sources: c.sources}
	copy.saved.Store(&values)
	return copy
}

// Rate converts fractional megabit settings to bits per second before applying any budget.
func (c *Config) Rate(key string, fallback int) int {
	v, e := strconv.ParseFloat(c.String(key, ""), 64)
	if e == nil && v >= 0.1 && v <= 1000 {
		return int(v * 1e6)
	}
	return fallback
}

// Float preserves fractional timeout settings.
func (c *Config) Float(key string, fallback float64) float64 {
	value, e := strconv.ParseFloat(c.String(key, ""), 64)
	if e != nil {
		return fallback
	}
	return value
}

// Int returns a decimal setting, falling back on malformed input.
func (c *Config) Int(key string, fallback int) int {
	n, e := strconv.Atoi(c.String(key, ""))
	if e != nil {
		return fallback
	}
	return n
}

// Bool accepts the same truthy values as the Python process.
func (c *Config) Bool(key string, fallback bool) bool {
	switch strings.ToLower(c.String(key, "")) {
	case "":
		return fallback
	case "true", "1", "on", "yes":
		return true
	}
	return false
}

// Secret reads either an environment variable or the corresponding mounted secret.
func Secret(key string) (string, error) {
	v := strings.TrimSpace(os.Getenv(key))
	p := strings.TrimSpace(os.Getenv(key + "_FILE"))
	if p == "" {
		return v, nil
	}
	if v != "" {
		return "", fmt.Errorf("choose %s or %s_FILE", key, key)
	}
	f, e := os.Open(p)
	if e != nil {
		return "", e
	}
	defer f.Close()
	b, e := io.ReadAll(io.LimitReader(f, 8193))
	v = strings.TrimSpace(string(b))
	if e != nil || len(b) > 8192 || v == "" || strings.ContainsRune(v, 0) {
		return "", fmt.Errorf("invalid %s_FILE", key)
	}
	return v, nil
}
