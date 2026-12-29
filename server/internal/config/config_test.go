package config

import (
	"os"
	"path/filepath"
	"testing"
)

// TestPrecedence ensures that saved settings win and empty env values inherit YAML.
func TestPrecedence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	if e := os.WriteFile(path, []byte("sessions:\n  SESSION_IDLE_HOURS: 1\n"), 0600); e != nil {
		t.Fatal(e)
	}
	t.Setenv("SCRCPYGATE_CONFIG_FILE", path)
	t.Setenv("SESSION_IDLE_HOURS", "")
	c, e := Load()
	if e != nil || c.Int("SESSION_IDLE_HOURS", 12) != 1 {
		t.Fatal(e)
	}
	t.Setenv("SESSION_IDLE_HOURS", "2")
	if c.Int("SESSION_IDLE_HOURS", 12) != 2 {
		t.Fatal("env")
	}
	if e = c.Apply([]byte(`{"SESSION_IDLE_HOURS":3}`)); e != nil || c.Int("SESSION_IDLE_HOURS", 12) != 3 {
		t.Fatal(e)
	}
}

// TestDeploymentEnvironment checks direct Compose values and the browser source label.
func TestDeploymentEnvironment(t *testing.T) {
	t.Setenv("SCRCPYGATE_COMPOSE_DEFAULTS", "true")
	t.Setenv("SG_RTC_TARGET", "")
	t.Setenv("SG_RTC_ENABLED", "false")
	t.Setenv("SG_AUTO_UPLINK_MBPS", "3.5")
	t.Setenv("SG_RTC_PUBLIC_PORT", "16500")
	t.Setenv("SESSION_IDLE_HOURS", "7")
	c, e := Load()
	if e != nil {
		t.Fatal(e)
	}
	if c.String("SG_RTC_TARGET", "fallback") != "fallback" || c.Bool("SG_RTC_ENABLED", true) || c.Rate("SG_AUTO_UPLINK_MBPS", 0) != 3500000 || c.Int("SESSION_IDLE_HOURS", 0) != 7 {
		t.Fatal("deployment environment ignored")
	}
	for _, f := range c.Fields("quality", false) {
		if f.Name == "SG_RTC_PUBLIC_PORT" && (f.Default != float64(16500) || f.Source != "env") {
			t.Fatal(f)
		}
		if f.Name == "VIDEO_QUEUE_SOFT_LIMIT" && (f.Default != float64(0) || f.Source != "compose") {
			t.Fatal(f)
		}
	}
}

// TestAutoBudgetDefaults keeps editor defaults and device overrides independent.
func TestAutoBudgetDefaults(t *testing.T) {
	t.Setenv("SG_AUTO_RATE_POLICY", "")
	t.Setenv("SG_AUTO_UPLINK_MBPS", "")
	c := &Config{}
	fields := map[string]any{}
	for _, f := range c.Fields("quality", true) {
		fields[f.Name] = f.Default
	}
	if fields["SG_AUTO_RATE_POLICY"] != "controller_first" || fields["SG_AUTO_UPLINK_MBPS"] != float64(10) {
		t.Fatal("unexpected automatic network defaults")
	}
	d := c.Encoder(`{"SG_AUTO_RATE_POLICY":"shared","SG_AUTO_UPLINK_MBPS":6.5}`)
	if d.String("SG_AUTO_RATE_POLICY", "") != "shared" || d.Rate("SG_AUTO_UPLINK_MBPS", 0) != 6500000 {
		t.Fatal("lost explicit device policy")
	}
}

// TestExactFieldNames rejects composite YAML keys and deployment keys inside a device override.
func TestExactFieldNames(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte("sessions:\n  REMEMBER_ENABLED SESSION_IDLE_HOURS: 1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SCRCPYGATE_CONFIG_FILE", path)
	if _, err := Load(); err == nil {
		t.Fatal("accepted a key spanning two settings")
	}
	t.Setenv("SESSION_IDLE_HOURS", "12")
	device := (&Config{}).Encoder(`{"webrtc":false,"SESSION_IDLE_HOURS":1}`)
	if device.Bool("webrtc", true) || device.Int("SESSION_IDLE_HOURS", 0) != 12 {
		t.Fatal("device settings crossed the encoder boundary")
	}
}

// TestComposePublicHost derives only the configured URL hostname and respects an explicit media address.
func TestComposePublicHost(t *testing.T) {
	t.Setenv("SCRCPYGATE_COMPOSE_DEFAULTS", "true")
	t.Setenv("SCRCPYGATE_CONFIG_FILE", "")
	t.Setenv("SG_RTC_PUBLIC_HOST", "")
	for raw, want := range map[string]string{
		"https://gate.example.org:8443": "gate.example.org",
		"http://192.168.10.21:5000":     "192.168.10.21",
		"http://localhost":              "",
		"https://[::1]":                 "",
		"invalid":                       "",
	} {
		t.Setenv("PUBLIC_BASE_URL", raw)
		cfg, err := Load()
		if err != nil || cfg.String("SG_RTC_PUBLIC_HOST", "") != want {
			t.Fatalf("public host for %s: %v %v", raw, cfg, err)
		}
	}
	t.Setenv("PUBLIC_BASE_URL", "https://gate.example.org")
	t.Setenv("SG_RTC_PUBLIC_HOST", "media.example.org")
	cfg, err := Load()
	if err != nil || cfg.String("SG_RTC_PUBLIC_HOST", "") != "media.example.org" {
		t.Fatal("explicit media host ignored")
	}
}

// TestComposeLANAddress selects only a configured private host address, independently of public UDP mapping.
func TestComposeLANAddress(t *testing.T) {
	t.Setenv("SCRCPYGATE_COMPOSE_DEFAULTS", "true")
	t.Setenv("SCRCPYGATE_CONFIG_FILE", "")
	t.Setenv("SG_RTC_LAN_IP", "")
	t.Setenv("SG_RTC_PUBLIC_PORT", "15501")
	for _, tc := range []struct{ bind, url, want string }{
		{"192.168.1.12", "https://gate.example.org", "192.168.1.12"},
		{"10.0.2.4", "http://192.168.2.4:8080", "10.0.2.4"},
		{"127.0.0.1", "http://192.168.2.4:8080", "192.168.2.4"},
		{"0.0.0.0", "https://gate.example.org", ""},
		{"203.0.113.20", "http://localhost:8080", ""},
		{"fd00::1", "http://[::1]", ""},
	} {
		t.Setenv("WEB_SCRCPY_BIND", tc.bind)
		t.Setenv("PUBLIC_BASE_URL", tc.url)
		c, err := Load()
		if err != nil || c.String("SG_RTC_LAN_IP", "") != tc.want {
			t.Fatalf("bind %q url %q: %v, %v", tc.bind, tc.url, c, err)
		}
	}
	t.Setenv("WEB_SCRCPY_BIND", "10.0.2.4")
	t.Setenv("SG_RTC_LAN_IP", "10.0.2.5")
	c, err := Load()
	if err != nil || c.String("SG_RTC_LAN_IP", "") != "10.0.2.5" {
		t.Fatal("explicit LAN address ignored")
	}
	if err := c.Apply([]byte(`{"SG_RTC_LAN_IP":"10.0.2.6"}`)); err != nil || c.String("SG_RTC_LAN_IP", "") != "10.0.2.6" {
		t.Fatal("runtime override ignored")
	}
}

// TestComposeSources keeps derived Compose values distinct from legacy YAML.
func TestComposeSources(t *testing.T) {
	t.Setenv("SCRCPYGATE_COMPOSE_DEFAULTS", "true")
	t.Setenv("SCRCPYGATE_CONFIG_FILE", "")
	t.Setenv("SG_RTC_PUBLIC_HOST", "")
	t.Setenv("PUBLIC_BASE_URL", "https://gate.example.org")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]Field{}
	for _, field := range cfg.Fields("quality", false) {
		got[field.Name] = field
	}
	for name, want := range map[string]any{
		"VIDEO_QUEUE_SOFT_LIMIT":         float64(0),
		"MAX_VIDEO_CONNECTIONS_PER_USER": float64(4),
		"SG_RTC_PUBLIC_HOST":             "gate.example.org",
	} {
		if got[name].Default != want || got[name].Source != "compose" {
			t.Fatalf("%s: got %+v, want %v from compose", name, got[name], want)
		}
	}
}

// TestLegacyYamlQueueSettings preserves values while runtime YAML is phased out.
func TestLegacyYamlQueueSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte("transport:\n  VIDEO_QUEUE_SOFT_LIMIT: 5\n  MAX_VIDEO_CONNECTIONS_PER_USER: 7\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SCRCPYGATE_COMPOSE_DEFAULTS", "")
	t.Setenv("SCRCPYGATE_CONFIG_FILE", path)
	t.Setenv("VIDEO_QUEUE_SOFT_LIMIT", "")
	t.Setenv("MAX_VIDEO_CONNECTIONS_PER_USER", "")
	cfg, err := Load()
	if err != nil || cfg.Int("VIDEO_QUEUE_SOFT_LIMIT", 0) != 5 || cfg.Int("MAX_VIDEO_CONNECTIONS_PER_USER", 0) != 7 {
		t.Fatal(err, cfg)
	}
}
