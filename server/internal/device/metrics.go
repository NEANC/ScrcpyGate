package device

import (
	"context"
	"maps"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const metricsCommand = "head -n 1 /proc/stat 2>/dev/null; printf '\\nMEMORY\\n'; head -c 8192 /proc/meminfo 2>/dev/null; printf '\\nCPU_END\\n'; sleep 1; head -n 1 /proc/stat 2>/dev/null; printf '\\nCPU_FALLBACK\\n'; if ! head -n 1 /proc/stat >/dev/null 2>&1; then dumpsys -t 1 cpuinfo 2>/dev/null | grep ' TOTAL:' | head -c 1024; fi; true"
const temperatureCommand = "printf 'THERMAL_HAL\\n'; dumpsys -t 1 thermalservice 2>/dev/null | head -c 8192; printf '\\nTHERMAL_SYSFS\\n'; sg_count=0; for sg_zone in /sys/class/thermal/thermal_zone*; do [ \"$sg_count\" -ge 64 ] && break; sg_count=$((sg_count + 1)); [ -r \"$sg_zone/type\" ] && [ -r \"$sg_zone/temp\" ] || continue; IFS= read -r sg_type < \"$sg_zone/type\"; case \"$sg_type\" in *cpu*|*CPU*) IFS= read -r sg_temp < \"$sg_zone/temp\"; printf '%s|%s\\n' \"$sg_type\" \"$sg_temp\";; esac; done; true"

type sample struct {
	at     time.Time
	values map[string]any
}

var cpuFallback = regexp.MustCompile(`(?m)^\s*(\d+(?:\.\d+)?)%\s+TOTAL:`)
var cpuSensor = regexp.MustCompile(`Temperature\{mValue=(-?\d{1,3}(?:\.\d{1,6})?),\s*mType=0,`)
var cpuZone = regexp.MustCompile(`(?i)^cpu(?:[0-9]+|[-_](?:thermal|big|little|cluster[0-9]*|[0-9]+))*\|(-?\d{1,6})$`)

// cpuTicks ignores guest counters already included in user time.
func cpuTicks(s string) (total, idle int64, ok bool) {
	fields := strings.Fields(s)
	if len(fields) < 5 || fields[0] != "cpu" {
		return
	}
	for i, f := range fields[1:min(len(fields), 9)] {
		n, e := strconv.ParseInt(f, 10, 60)
		if e != nil || n < 0 {
			return 0, 0, false
		}
		total += n
		if i == 3 || i == 4 {
			idle += n
		}
	}
	return total, idle, true
}

// temperature only considers current HAL CPU sensors and explicitly named sysfs CPU zones.
func temperature(raw string) (any, any) {
	if len(raw) > 16384 {
		return nil, nil
	}
	hal, sys, _ := strings.Cut(strings.ReplaceAll(raw, "\r\n", "\n"), "\nTHERMAL_SYSFS\n")
	_, block, ok := strings.Cut(hal, "Current temperatures from HAL:\n")
	value := -1000.0
	if ok {
		for _, line := range strings.Split(block, "\n") {
			if line != "" && line[0] != ' ' && line[0] != '\t' {
				break
			}
			for _, m := range cpuSensor.FindAllStringSubmatch(line, -1) {
				v, _ := strconv.ParseFloat(m[1], 64)
				if v >= -20 && v <= 150 {
					value = max(value, v)
				}
			}
		}
	}
	if value >= -20 {
		return math.Round(value*10) / 10, "cpu_thermal_hal"
	}
	for i, line := range strings.Split(sys, "\n") {
		if i >= 64 {
			break
		}
		if m := cpuZone.FindStringSubmatch(line); m != nil {
			n, _ := strconv.Atoi(m[1])
			if n >= -20000 && n <= 150000 {
				value = max(value, float64(n)/1000)
			}
		}
	}
	if value >= -20 {
		return math.Round(value*10) / 10, "cpu_thermal_sysfs"
	}
	return nil, nil
}

// parseMetrics leaves unsupported readings null and never infers CPU temperature from battery state.
func parseMetrics(raw, thermal, battery, power string) map[string]any {
	out := map[string]any{"cpu_percent": nil, "cpu_source": nil, "memory_total_bytes": nil, "memory_used_bytes": nil, "battery_percent": nil, "screen_on": nil}
	out["temperature_celsius"], out["temperature_source"] = temperature(thermal)
	power = strings.TrimSpace(power)
	switch {
	case strings.Contains(power, "mWakefulness=Awake") || strings.Contains(power, "Display Power: state=ON"):
		out["screen_on"] = true
	case strings.Contains(power, "mWakefulness=Asleep") || strings.Contains(power, "Display Power: state=OFF"):
		out["screen_on"] = false
	}
	values := map[string]int64{}
	for _, line := range strings.Split(battery, "\n") {
		f := strings.Fields(line)
		if len(f) == 2 {
			if n, e := strconv.ParseInt(f[1], 10, 32); e == nil {
				values[f[0]] = n
			}
		}
	}
	if level, ok := values["level:"]; ok && level >= 0 && values["scale:"] > 0 && level <= values["scale:"] {
		out["battery_percent"] = math.Round(1000*float64(level)/float64(values["scale:"])) / 10
	}
	if len(raw) > 24576 {
		return out
	}
	start, rest, ok := strings.Cut(strings.ReplaceAll(raw, "\r\n", "\n"), "\nMEMORY\n")
	memory, end, found := strings.Cut(rest, "\nCPU_END\n")
	if !ok || !found {
		return out
	}
	end, fallback, _ := strings.Cut(end, "\nCPU_FALLBACK\n")
	a, b, first := cpuTicks(start)
	x, y, last := cpuTicks(end)
	if first && last && x > a && y >= b && y-b <= x-a {
		out["cpu_percent"] = math.Round(1000*float64(x-a-y+b)/float64(x-a)) / 10
		out["cpu_source"] = "proc_stat"
	} else if m := cpuFallback.FindStringSubmatch(fallback); m != nil {
		if n, e := strconv.ParseFloat(m[1], 64); e == nil && n <= 100 {
			out["cpu_percent"] = math.Round(n*10) / 10
			out["cpu_source"] = "dumpsys_cpuinfo"
		}
	}
	values = map[string]int64{}
	for _, line := range strings.Split(memory, "\n") {
		f := strings.Fields(line)
		if len(f) == 3 && f[2] == "kB" {
			if n, e := strconv.ParseInt(f[1], 10, 53); e == nil && n >= 0 {
				values[f[0]] = n * 1024
			}
		}
	}
	if available, known := values["MemAvailable:"]; known && values["MemTotal:"] > 0 && available <= values["MemTotal:"] {
		out["memory_total_bytes"] = values["MemTotal:"]
		out["memory_used_bytes"] = values["MemTotal:"] - available
	}
	return out
}

// Metrics samples at most two devices concurrently and caches the independent results for ten seconds.
func (m *Manager) Metrics(ctx context.Context, target string) map[string]any {
	m.mu.Lock()
	if v, ok := m.samples[target]; ok && time.Since(v.at) < 10*time.Second {
		m.mu.Unlock()
		data := maps.Clone(v.values)
		data["cached"] = true
		return data
	}
	if m.pending[target] || len(m.pending) >= 2 {
		m.mu.Unlock()
		return map[string]any{"status": "busy", "cached": false, "sampled_at": nil}
	}
	m.pending[target] = true
	m.mu.Unlock()
	raw, e := m.ADB.Command(ctx, target, 4*time.Second, "shell", metricsCommand)
	var thermal, battery, power string
	if e == nil {
		extra, _ := m.ADB.Command(ctx, target, 3*time.Second, "shell", temperatureCommand+"; printf '\\nBATTERY\\n'; dumpsys -t 1 battery | head -c 2048; printf '\\nPOWER\\n'; dumpsys -t 1 power | grep -E 'mWakefulness=|Display Power:' | head -c 1024")
		thermal, extra, _ = strings.Cut(strings.ReplaceAll(extra, "\r\n", "\n"), "\nBATTERY\n")
		battery, power, _ = strings.Cut(extra, "\nPOWER\n")
	}
	out := parseMetrics(raw, thermal, battery, power)
	status, reason := "unavailable", "metrics_unsupported"
	switch {
	case e == context.DeadlineExceeded:
		reason = "adb_timeout"
	case e != nil:
		reason = "adb_unavailable"
	case out["cpu_percent"] != nil && out["memory_used_bytes"] != nil:
		status = "ok"
		reason = ""
	case out["cpu_percent"] != nil || out["memory_used_bytes"] != nil:
		status = "partial"
	}
	out["status"] = status
	out["reason"] = reason
	out["cached"] = false
	out["sampled_at"] = time.Now().Unix()
	m.mu.Lock()
	delete(m.pending, target)
	if len(m.samples) >= 128 {
		for k := range m.samples {
			delete(m.samples, k)
			break
		}
	}
	m.samples[target] = sample{time.Now(), out}
	m.mu.Unlock()
	return maps.Clone(out)
}
