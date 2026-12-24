package config

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

//go:embed runtime.json
var editor []byte

type Field struct {
	Name    string `json:"name"`
	Group   string `json:"group"`
	Area    string `json:"area"`
	Kind    string `json:"kind"`
	ZH      string `json:"zh"`
	EN      string `json:"en"`
	Default any    `json:"default"`
	Rule    any    `json:"rule"`
	Source  string `json:"source"`
	Global  *bool  `json:"global_enabled,omitempty"`
}

var schema []Field
var dnsLabel = regexp.MustCompile(`^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)

// init uses the same field names for YAML and the online editor.
func init() {
	if e := json.Unmarshal(editor, &schema); e != nil {
		panic(e)
	}
	for _, f := range schema {
		fields[f.Group] += " " + f.Name
	}
}

// rtcAddress accepts a unicast IPv4 literal or a DNS name for the public endpoint.
func rtcAddress(v string, public bool) bool {
	if v == "" {
		return true
	}
	if a, e := netip.ParseAddr(v); e == nil {
		return a.Is4() && a.IsGlobalUnicast() && a.As4()[0] > 0 && a.As4()[0] < 224
	}
	labels := strings.Split(v, ".")
	if !public || len(labels) < 2 || strings.Trim(labels[len(labels)-1], "0123456789") == "" {
		return false
	}
	for _, part := range labels {
		if !dnsLabel.MatchString(part) {
			return false
		}
	}
	return true
}

// Accepts enforces the declared JSON type and value range before persistence.
func (f Field) Accepts(v any) bool {
	switch f.Kind {
	case "bool":
		_, ok := v.(bool)
		return ok
	case "str":
		s, ok := v.(string)
		if !ok {
			return false
		}
		if list, ok := f.Rule.([]any); ok {
			return slices.Contains(list, any(s))
		}
		if utf8.RuneCountInString(s) > int(f.Rule.(float64)) {
			return false
		}
		switch f.Name {
		case "site_title":
			return strings.TrimSpace(s) != ""
		case "SG_RTC_LAN_IP", "SG_RTC_PUBLIC_HOST":
			return rtcAddress(s, f.Name == "SG_RTC_PUBLIC_HOST")
		}
		return true
	default:
		n, ok := v.(float64)
		bounds := f.Rule.([]any)
		return ok && (f.Kind == "float" || n == math.Trunc(n)) && n >= bounds[0].(float64) && n <= bounds[1].(float64)
	}
}

// Fields returns inherited values without exposing environment keys outside the public schema.
func (c *Config) Fields(area string, device bool) []Field {
	out := []Field{}
	base := &Config{file: c.file}
	for _, f := range schema {
		if area != "" && f.Area != area || device && f.Group != "encoder" {
			continue
		}
		if f.Name == "SG_RTC_PUBLIC_PORT" {
			f.Default = float64(base.Int("SG_RTC_UDP_PORT", 5001))
		}
		if f.Name == "SCRCPY_STREAM_START_RESPONSE_TIMEOUT" {
			f.Rule = []any{0.25, max(0.25, min(30.0, base.Float("SCRCPY_STREAM_HEALTH_TIMEOUT", 5)))}
		}
		f.Source = "default"
		if _, ok := c.file[f.Name]; ok {
			f.Source = "yaml"
		}
		if os.Getenv(f.Name) != "" {
			f.Source = "env"
		}
		defaults := base
		if device {
			defaults = c
			f.Source = "global"
		}
		raw := defaults.String(f.Name, fmt.Sprint(f.Default))
		var value any = raw
		switch f.Kind {
		case "bool":
			value = defaults.Bool(f.Name, f.Default.(bool))
		case "float", "int":
			n, e := strconv.ParseFloat(raw, 64)
			if e == nil {
				value = n
			}
		}
		if f.Accepts(value) {
			f.Default = value
		}
		out = append(out, f)
	}
	return out
}
