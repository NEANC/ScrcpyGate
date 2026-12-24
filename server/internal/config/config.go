// Package config resolves the same runtime settings as the browser settings editor.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"go.yaml.in/yaml/v3"
	"io"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
)

type Config struct {
	file  map[string]string
	saved atomic.Pointer[map[string]any]
}

// Load flattens the six supported groups without allowing credentials in runtime YAML.
func Load() (*Config, error) {
	c := &Config{file: map[string]string{}}
	if c.Bool("SCRCPYGATE_COMPOSE_DEFAULTS", false) {
		c.file["VIDEO_QUEUE_SOFT_LIMIT"] = "0"
		c.file["MAX_VIDEO_CONNECTIONS_PER_USER"] = "4"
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
			if !strings.Contains(" "+names+" ", " "+k+" ") {
				return nil, fmt.Errorf("invalid setting %q", k)
			}
			c.file[k] = v
		}
	}
	return c, nil
}

var fields = map[string]string{
	"adb":       "SCRCPY_CODEC_PROBE cache_seconds retry_seconds probe_timeout ADB_AUTOCONNECT ADB_HEARTBEAT_INTERVAL ADB_CONNECT_TIMEOUT ADB_RECONNECT_BACKOFF ADB_HEARTBEAT_CONCURRENCY ADB_ROTATION_RESTART_FALLBACK ADB_ROTATION_POLL_INTERVAL",
	"encoder":   "SCRCPY_BITRATE_MODE SG_AUTO_UPLINK_MBPS SG_AUTO_RATE_POLICY max_mbps SCRCPY_I_FRAME_INTERVAL SCRCPY_LOW_LATENCY_ENCODER_HINTS",
	"login":     "site_title login_notice show_version",
	"logs":      "LOG_LEVEL SCRCPY_SERVER_LOG_LEVEL LOG_FILE_ENABLED LOG_MAX_BYTES LOG_BACKUP_COUNT VIEWER_WATCH_RETENTION_DAYS",
	"sessions":  "REMEMBER_ENABLED SESSION_IDLE_HOURS SESSION_MAX_DAYS REMEMBER_USER_DAYS REMEMBER_ADMIN_DAYS MAX_SESSIONS_PER_USER",
	"transport": "SG_RTC_ENABLED SG_TURN_TRANSPORT SG_RTC_LAN_IP SG_RTC_PUBLIC_HOST SG_RTC_PUBLIC_PORT SCRCPY_SERVER_VERSION VIDEO_QUEUE_MAXSIZE VIDEO_QUEUE_SOFT_LIMIT VIDEO_QUEUE_MAX_BYTES MAX_VIDEO_CONNECTIONS_PER_USER VIDEO_SEND_TIMEOUT_SECONDS VIDEO_RESET_COOLDOWN SCRCPY_STREAM_START_RESPONSE_TIMEOUT MIRROR_VIEWER_DISCONNECT_GRACE",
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

// String resolves runtime overrides, deployment environment, YAML, then defaults.
func (c *Config) String(key, fallback string) string {
	if saved := c.saved.Load(); saved != nil {
		if v, ok := (*saved)[key]; ok {
			return fmt.Sprint(v)
		}
	}
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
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
	for _, key := range strings.Fields(fields["encoder"] + " webrtc") {
		if v, ok := local[key]; ok {
			values[key] = v
		}
	}
	copy := &Config{file: c.file}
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
