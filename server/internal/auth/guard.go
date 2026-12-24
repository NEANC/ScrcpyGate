package auth

import (
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Policy struct {
	Enabled  bool `json:"enabled"`
	Captcha  bool `json:"captcha_enabled"`
	After    int  `json:"captcha_after_failures"`
	Limit    int  `json:"lockout_threshold"`
	Window   int  `json:"failure_window_seconds"`
	Lock     int  `json:"lockout_seconds"`
	TTL      int  `json:"captcha_ttl_seconds"`
	Interval int  `json:"captcha_issue_interval_seconds"`
	Base     int  `json:"captcha_bits_base"`
	Step     int  `json:"captcha_bits_step"`
	Max      int  `json:"captcha_bits_max"`
}
type Guard struct {
	db       *storage.Store
	mu       sync.Mutex
	key      []byte
	policy   Policy
	issued   map[string]time.Time
	failures map[string][][2]any
	locked   map[string]float64
}
type Status struct {
	Policy
	Failures, Retry int
	Required        bool
}
type field struct {
	env              string
	value, low, high int
}

var fields = map[string]field{
	"enabled": {"LOGIN_RATE_LIMIT_ENABLED", 1, 0, 0}, "captcha_enabled": {"LOGIN_CAPTCHA_ENABLED", 1, 0, 0},
	"captcha_after_failures": {"LOGIN_CAPTCHA_AFTER_FAILURES", 1, 1, 100}, "lockout_threshold": {"LOGIN_RATE_LIMIT_MAX", 3, 1, 100},
	"failure_window_seconds": {"LOGIN_RATE_LIMIT_WINDOW_SECONDS", 900, 10, 86400}, "lockout_seconds": {"LOGIN_LOCKOUT_SECONDS", 300, 10, 86400},
	"captcha_ttl_seconds": {"LOGIN_CAPTCHA_TTL_SECONDS", 120, 10, 3600}, "captcha_issue_interval_seconds": {"LOGIN_CAPTCHA_ISSUE_INTERVAL_SECONDS", 2, 0, 60},
	"captcha_bits_base": {"LOGIN_CAPTCHA_BITS_BASE", 14, 8, 26}, "captcha_bits_step": {"LOGIN_CAPTCHA_BITS_STEP", 2, 0, 8}, "captcha_bits_max": {"LOGIN_CAPTCHA_BITS_MAX", 18, 8, 28},
}

// resolve normalizes policy values, giving explicit changes precedence over saved and deployment settings.
func (g *Guard) resolve(patch map[string]any, defaults bool) (Policy, []string, error) {
	values := map[string]any{}
	var p Policy
	overrides := []string{}
	for key, f := range fields {
		raw := strings.TrimSpace(os.Getenv(f.env))
		if !defaults {
			if saved := g.db.Setting("login_guard_"+key, ""); saved != "" {
				raw = saved
				overrides = append(overrides, key)
			}
		}
		if v, ok := patch[key]; ok {
			raw = fmt.Sprint(v)
		}
		if f.high == 0 {
			switch strings.ToLower(raw) {
			case "", "true", "yes", "1", "on":
				values[key] = true
			case "false", "no", "off", "0":
				values[key] = false
			default:
				return p, nil, fmt.Errorf("invalid %s", key)
			}
		} else {
			n := f.value
			if raw != "" {
				v, e := strconv.Atoi(raw)
				if e != nil || v < f.low || v > f.high {
					return p, nil, fmt.Errorf("invalid %s", key)
				}
				n = v
			}
			values[key] = n
		}
	}
	b, _ := json.Marshal(values)
	if e := json.Unmarshal(b, &p); e != nil {
		return p, nil, e
	}
	if p.Base > p.Max || p.Enabled && p.Captcha && p.After >= p.Limit {
		return p, nil, errors.New("invalid captcha threshold or complexity")
	}
	return p, overrides, nil
}

// New restores persisted lockouts and the original signing key before accepting requests.
func New(db *storage.Store) (*Guard, error) {
	g := &Guard{db: db, issued: map[string]time.Time{}, failures: map[string][][2]any{}, locked: map[string]float64{}}
	var e error
	if g.policy, _, e = g.resolve(nil, false); e != nil {
		return nil, e
	}
	if _, e = db.Exec("INSERT OR IGNORE INTO settings(key,value) VALUES('login_captcha_hmac_key',?)", randomID()+randomID()); e != nil {
		return nil, e
	}
	g.key, e = hex.DecodeString(db.Setting("login_captcha_hmac_key", ""))
	if e != nil || len(g.key) < 32 {
		return nil, errors.New("invalid login signing key")
	}
	var a, b string
	e = db.QueryRow("SELECT failures_json,locked_until_json FROM login_guard_state WHERE singleton='state'").Scan(&a, &b)
	if e == sql.ErrNoRows {
		return g, nil
	}
	if e != nil {
		return nil, e
	}
	if json.Unmarshal([]byte(a), &g.failures) != nil || json.Unmarshal([]byte(b), &g.locked) != nil || g.failures == nil || g.locked == nil {
		return nil, errors.New("invalid login state")
	}
	return g, nil
}

// Save validates partial updates and atomically replaces the active policy.
func (g *Guard) Save(m map[string]any) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	reset := m["reset"] == true
	updates := map[string]string{}
	for k, v := range m {
		if k == "reset" {
			continue
		}
		if _, ok := fields[k]; !ok {
			return errors.New("unknown setting")
		}
		updates["login_guard_"+k] = fmt.Sprint(v)
	}
	p, _, e := g.resolve(m, reset)
	if e != nil {
		return e
	}
	if reset {
		if len(updates) > 0 {
			return errors.New("invalid reset")
		}
		_, e = g.db.Exec("DELETE FROM settings WHERE key GLOB 'login_guard_*'")
	} else {
		e = g.db.Save(updates)
	}
	if e == nil {
		g.policy = p
	}
	return e
}

// Normalize keeps account counters case-insensitive while proof bindings remain exact.
func Normalize(name string) string {
	r := []rune(strings.TrimSpace(name))
	return string(r[:min(64, len(r))])
}

// prune drops expired lockouts and attempts before a decision.
func (g *Guard) prune(now float64) {
	for k, v := range g.locked {
		if v <= now {
			delete(g.locked, k)
			delete(g.failures, k)
		}
	}
	for k, v := range g.failures {
		keep := v[:0]
		for _, entry := range v {
			if ts, ok := entry[1].(float64); ok && ts >= now-float64(g.policy.Window) {
				keep = append(keep, entry)
			}
		}
		if len(keep) == 0 {
			delete(g.failures, k)
		} else {
			g.failures[k] = keep
		}
	}
}

// status combines per-source and per-user thresholds without locking a username.
func (g *Guard) status(ip, name string, now float64) Status {
	s := Status{Policy: g.policy}
	if !s.Enabled {
		return s
	}
	g.prune(now)
	if until := g.locked["ip:"+ip]; until > now {
		s.Retry = int(until-now) + 1
	}
	s.Failures = len(g.failures["ip:"+ip])
	s.Required = s.Captcha && max(s.Failures, len(g.failures["user:"+strings.ToLower(Normalize(name))])) >= s.After
	return s
}

// Status reports the current login challenge and lockout requirements.
func (g *Guard) Status(ip, name string) Status {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.status(ip, name, float64(time.Now().UnixMilli())/1000)
}

// persist keeps the existing [username,timestamp] representation.
func (g *Guard) persist() error {
	a, _ := json.Marshal(g.failures)
	b, _ := json.Marshal(g.locked)
	_, e := g.db.Exec("INSERT OR REPLACE INTO login_guard_state VALUES('state',?,?,unixepoch())", string(a), string(b))
	return e
}

// Reserve charges before slow password verification. A successful login removes its own entries.
func (g *Guard) Reserve(ip, name string) (Status, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := float64(time.Now().UnixMilli()) / 1000
	st := g.status(ip, name, now)
	if !st.Enabled || st.Retry > 0 {
		return st, nil
	}
	user := strings.ToLower(Normalize(name))
	for _, k := range []string{"ip:" + ip, "user:" + user} {
		if _, exists := g.failures[k]; !exists && len(g.failures)+len(g.locked) >= 10000 {
			return st, errors.New("login guard capacity")
		}
		v := append(g.failures[k], [2]any{user, now})
		g.failures[k] = v[max(0, len(v)-st.Limit):]
	}
	if len(g.failures["ip:"+ip]) >= st.Limit {
		g.locked["ip:"+ip] = now + float64(st.Lock)
	}
	return st, g.persist()
}

// Success preserves failures charged to other accounts sharing the same address.
func (g *Guard) Success(ip, name string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	user := strings.ToLower(Normalize(name))
	delete(g.failures, "user:"+user)
	key := "ip:" + ip
	v := g.failures[key]
	remaining := v[:0]
	for _, entry := range v {
		if entry[0] != user {
			remaining = append(remaining, entry)
		}
	}
	if len(remaining) == 0 {
		delete(g.failures, key)
	} else {
		g.failures[key] = remaining
	}
	if len(remaining) == 0 {
		delete(g.locked, key)
	}
	return g.persist()
}

// Unlock removes one exact key, leaving unrelated failures intact.
func (g *Guard) Unlock(key string) (bool, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !strings.HasPrefix(key, "ip:") && !strings.HasPrefix(key, "user:") {
		return false, errors.New("invalid key")
	}
	cleared := len(g.failures[key]) > 0 || g.locked[key] > 0
	delete(g.locked, key)
	delete(g.failures, key)
	return cleared, g.persist()
}

// Snapshot returns the security page's public contract without signing material.
func (g *Guard) Snapshot() map[string]any {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := float64(time.Now().UnixMilli()) / 1000
	g.prune(now)
	active, locked := []any{}, []any{}
	for k, v := range g.locked {
		if strings.HasPrefix(k, "ip:") {
			locked = append(locked, map[string]any{"ip": k[3:], "key": k, "retry_after": int(v-now) + 1, "locked_until": v})
		}
	}
	for k, v := range g.failures {
		if strings.HasPrefix(k, "ip:") && g.locked[k] == 0 {
			active = append(active, map[string]any{"ip": k[3:], "key": k, "failures": len(v)})
		}
	}
	defaults, _, _ := g.resolve(nil, true)
	_, overrides, _ := g.resolve(nil, false)
	configured := false
	for _, f := range fields {
		if os.Getenv(f.env) != "" {
			configured = true
		}
	}
	return map[string]any{"pow_provider": "builtin", "locked": locked, "active": active, "config": g.policy, "defaults": defaults, "overridden": overrides, "persisted": true, "deployment_configured": configured}
}
