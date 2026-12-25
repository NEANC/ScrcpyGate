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

// TestComposeOverrides checks explicit deployment values, resets and the browser's source label.
func TestComposeOverrides(t *testing.T) {
	t.Setenv("SG_RTC_TARGET", "stale")
	t.Setenv("SCRCPYGATE_COMPOSE_SG_RTC_TARGET", "set:")
	t.Setenv("SCRCPYGATE_COMPOSE_SG_RTC_ENABLED", "set:false")
	t.Setenv("SCRCPYGATE_COMPOSE_AUTO_UPLINK_MBPS", "set:3.5")
	t.Setenv("SCRCPYGATE_COMPOSE_SCRCPY_SERVER_VERSION", "set:5.1")
	t.Setenv("SCRCPYGATE_COMPOSE_SG_RTC_PUBLIC_PORT", "set:16500")
	t.Setenv("SCRCPYGATE_COMPOSE_SESSION_IDLE_HOURS", "set:10")
	t.Setenv("SESSION_IDLE_HOURS", "7")
	c, e := Load()
	if e != nil {
		t.Fatal(e)
	}
	if c.String("SG_RTC_TARGET", "") != "" || c.Bool("SG_RTC_ENABLED", true) || c.Rate("SG_AUTO_UPLINK_MBPS", 0) != 3500000 || c.Int("SESSION_IDLE_HOURS", 0) != 7 {
		t.Fatal("tagged overrides ignored or unapproved setting applied")
	}
	for _, f := range c.Fields("quality", false) {
		if f.Name == "SG_RTC_PUBLIC_PORT" && (f.Default != float64(16500) || f.Source != "env") {
			t.Fatal(f)
		}
	}
	if c.String("SCRCPY_SERVER_VERSION", "") != "5.1" {
		t.Fatal("version override")
	}
	if e := c.Apply([]byte(`{"SCRCPY_SERVER_VERSION":"3.1"}`)); e != nil || c.String("SCRCPY_SERVER_VERSION", "") != "3.1" {
		t.Fatal("saved value lost")
	}
}
