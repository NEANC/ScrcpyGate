// Package notification owns delivery policy. Only the final OnePush request runs in Python.
package notification

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"net"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const setting = "push_onepush_config"

var titles = map[string]string{"device_offline": "设备离线", "account_expiring": "账户即将到期", "account_expired": "账户已到期", "alas_error": "ALAS 实例异常"}
var variables = []string{"event", "username", "qq", "device", "title", "message", "expires_at", "days"}
var defaultTemplate = map[string]any{"user_id": "{qq}", "title": "{title}", "content": "{message}", "event": "{event}"}
var recipientFields = map[string]string{"gocqhttp": "user_id", "bark": "key", "dingtalk": "token", "discord": "webhook", "pushplus": "topic", "pushdeer": "pushkey", "qmsg": "qq", "serverchan": "sckey", "serverchanturbo": "sctkey", "smtp": "to", "telegram": "userid", "wechatworkapp": "touser", "wechatworkbot": "key", "lark": "webhook", "gotify": "token", "ntfy": "topic", "wpush": "apikey"}
var headerName = regexp.MustCompile(`^[a-zA-Z0-9-]{1,80}$`)
var qqNumber = regexp.MustCompile(`^[0-9]{5,15}$`)
var ErrMissing = errors.New("configure OnePush first")
var ErrConfig = errors.New("invalid notification configuration")

type Queue struct {
	DB   *storage.Store
	Root string
}
type Config struct {
	Enabled  bool              `json:"enabled"`
	Provider string            `json:"provider"`
	URL      string            `json:"url"`
	Token    string            `json:"token"`
	Params   map[string]any    `json:"params"`
	Method   string            `json:"method"`
	Template map[string]any    `json:"template"`
	Headers  map[string]string `json:"headers"`
	Events   []string          `json:"events"`
	Clear    []string          `json:"clear,omitempty"`
}

// load returns only authenticated configuration from the legacy encrypted setting.
func (q Queue) load() (Config, error) {
	return q.loadFrom(q.DB)
}

// loadFrom reads the channel within the incoming alert transaction.
func (q Queue) loadFrom(db interface{ QueryRow(string, ...any) *sql.Row }) (Config, error) {
	c := Config{Provider: "custom", Method: "POST", Events: []string{}}
	var raw string
	if e := db.QueryRow("SELECT value FROM settings WHERE key=?", setting).Scan(&raw); e != nil && !errors.Is(e, sql.ErrNoRows) {
		return c, e
	}
	if raw == "" {
		return c, nil
	}
	text, e := q.DB.Unseal("p1:", raw)
	if e != nil {
		return c, e
	}
	e = json.Unmarshal([]byte(text), &c)
	return c, e
}

// Save retains masked fields only when the provider and endpoint are unchanged.
func (q Queue) Save(c Config) error {
	old, e := q.load()
	if e != nil {
		return e
	}
	if c.Provider == "" {
		c.Provider = "custom"
	}
	if c.Provider == old.Provider {
		if c.Params == nil {
			c.Params = map[string]any{}
		}
		// Do not forward saved credentials to a replacement service address.
		for _, key := range []string{"host", "port", "url", "api_url", "base_url", "custom_url", "webhook", "endpoint"} {
			value := c.Params[key]
			if slices.Contains(c.Clear, "param:"+key) || (value != nil && value != "" && fmt.Sprint(value) != fmt.Sprint(old.Params[key])) {
				old.Params = nil
				old.Headers = nil
				break
			}
		}
		for key, value := range old.Params {
			if slices.Contains(c.Clear, "param:"+key) {
				delete(c.Params, key)
			} else if current, exists := c.Params[key]; !exists || current == "" {
				c.Params[key] = value
			}
		}
		if c.URL == "" && !slices.Contains(c.Clear, "url") {
			c.URL = old.URL
		}
		if c.URL == old.URL {
			if c.Token == "" && !slices.Contains(c.Clear, "token") {
				c.Token = old.Token
			}
			if len(c.Headers) == 0 && !slices.Contains(c.Clear, "headers") {
				c.Headers = old.Headers
			}
			if len(c.Template) == 0 && !slices.Contains(c.Clear, "template") {
				c.Template = old.Template
			}
		}
	}
	c.Clear = nil
	if _, ok := providerFields[c.Provider]; !ok {
		return ErrConfig
	}
	if c.Params == nil {
		c.Params = map[string]any{}
	}
	for key, value := range c.Params {
		if !slices.Contains(providerFields[c.Provider], key) || len(fmt.Sprint(value)) > 2048 {
			return ErrConfig
		}
		if key != "port" && key != "ssl" && key != "starttls" {
			if _, ok := value.(string); !ok {
				return ErrConfig
			}
		}
		if key == "ssl" || key == "starttls" {
			if _, ok := value.(bool); !ok {
				return ErrConfig
			}
		}
		if key == "port" {
			port, parseErr := strconv.Atoi(fmt.Sprint(value))
			if parseErr != nil || port < 1 || port > 65535 {
				return ErrConfig
			}
		}
	}
	if c.Provider == "smtp" && (c.Params["ssl"] == true) == (c.Params["starttls"] == true) {
		return ErrConfig
	}
	if c.Headers == nil {
		c.Headers = map[string]string{}
	}
	if c.Events == nil {
		c.Events = []string{}
	}
	if c.URL != "" {
		u, parseErr := url.Parse(c.URL)
		if parseErr != nil || len(c.URL) > 2048 || u.Hostname() == "" || u.User != nil || u.Fragment != "" || (u.Scheme != "https" && u.Scheme != "http") || (c.Provider == "gocqhttp" && u.RawQuery != "") {
			return ErrConfig
		}
		if u.Port() != "" {
			if n, parseErr := strconv.Atoi(u.Port()); parseErr != nil || n < 1 || n > 65535 {
				return ErrConfig
			}
		}
	}
	if (c.Provider == "custom" || c.Provider == "gocqhttp") && c.URL == "" {
		return ErrConfig
	}
	if len(c.Token) > 512 || len(c.Headers) > 8 {
		return ErrConfig
	}
	for k, v := range c.Headers {
		if !headerName.MatchString(k) || len(v) > 512 || strings.ContainsAny(v, "\r\n") {
			return ErrConfig
		}
		switch strings.ToLower(k) {
		case "host", "content-length", "connection", "transfer-encoding", "proxy-authorization":
			return ErrConfig
		}
	}
	for _, event := range c.Events {
		if titles[event] == "" {
			return ErrConfig
		}
	}
	if c.Method == "" {
		c.Method = "POST"
	}
	c.Method = strings.ToUpper(c.Method)
	if c.Method != "POST" && c.Method != "GET" {
		return ErrConfig
	}
	if len(c.Template) == 0 {
		c.Template = defaultTemplate
	}
	if b, e := json.Marshal(c.Template); e != nil || len(b) > 4096 {
		return ErrConfig
	}
	raw, e := json.Marshal(c)
	if e != nil {
		return e
	}
	enc, e := q.DB.Seal("p1:", string(raw))
	if e != nil {
		return e
	}
	return q.DB.Save(map[string]string{setting: enc})
}

// samples contains synthetic notices independent of any real accounts.
func samples() map[string]map[string]string {
	return map[string]map[string]string{
		"test":             {"title": "ScrcpyGate", "message": "Test notification"},
		"alas_error":       {"title": "[测试] ALAS 实例异常", "message": "Demo-01 · alas · ScriptError", "device": "Demo-01"},
		"device_offline":   {"title": "[测试] 设备离线", "message": "Demo-01", "device": "Demo-01"},
		"account_expiring": {"title": "[测试] 账户即将到期", "message": "3 天 · 示例账户", "days": "3"},
		"account_expired":  {"title": "[测试] 账户已到期", "message": "0 天 · 示例账户", "days": "0"},
	}
}

// Public returns only the connection summary and template metadata.
func (q Queue) Public() (map[string]any, error) {
	c, e := q.load()
	if e != nil {
		return nil, e
	}
	u, e := url.Parse(c.URL)
	if e != nil {
		return nil, e
	}
	tmpl, _ := json.Marshal(c.Template)
	def, _ := json.Marshal(defaultTemplate)
	if c.Events == nil {
		c.Events = []string{}
	}
	parameterSet := map[string]bool{}
	params := map[string]any{}
	for key, value := range c.Params {
		parameterSet[key] = value != nil && value != ""
		if strings.Contains(key, "password") || strings.Contains(key, "secret") || strings.Contains(key, "token") || strings.Contains(key, "key") || key == "sign" || key == "api_url" || key == "url" || key == "webhook" || key == "endpoint" || key == "base_url" || key == "custom_url" {
			params[key] = ""
		} else {
			params[key] = value
		}
	}
	return map[string]any{"configured": c.Provider != "custom" && len(c.Params) > 0 || c.URL != "", "provider": c.Provider, "providers": providerCatalog(), "params": params, "enabled": c.Enabled, "method": c.Method, "endpoint_host": u.Hostname(), "events": c.Events, "samples": samples(), "variables": variables, "uses_qq": c.Provider == "gocqhttp" || c.Provider == "custom" && (len(c.Template) == 0 || bytes.Contains(tmpl, []byte("{qq}"))), "token_set": c.Token != "", "params_set": parameterSet, "headers_set": len(c.Headers) > 0, "template_set": len(c.Template) > 0, "template_custom": len(c.Template) > 0 && !bytes.Equal(tmpl, def)}, nil
}

// render expands only original placeholders so values cannot inject extra substitutions.
func render(v any, replacer *strings.Replacer) any {
	switch x := v.(type) {
	case string:
		return replacer.Replace(x)
	case map[string]any:
		out := map[string]any{}
		for k, item := range x {
			out[k] = render(item, replacer)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = render(item, replacer)
		}
		return out
	}
	return v
}

// send starts a short-lived worker with no server credentials in argv, logs or the inherited environment.
func (q Queue) send(ctx context.Context, c Config, v map[string]string) error {
	if c.Provider == "custom" {
		if len(c.Template) == 0 {
			c.Template = defaultTemplate
		}
		var pairs []string
		for _, k := range variables {
			pairs = append(pairs, "{"+k+"}", v[k])
		}
		c.Template = render(c.Template, strings.NewReplacer(pairs...)).(map[string]any)
	}
	payload, e := json.Marshal(map[string]any{"config": c, "variables": v})
	if e != nil || len(payload) > 131072 {
		return ErrConfig
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "python", "-B", "-m", "workers.onepush")
	cmd.Dir = q.Root
	cmd.Env = []string{"PYTHONUTF8=1"}
	for _, key := range []string{"PATH", "SYSTEMROOT", "TEMP", "TMP", "LANG", "NOTIFICATION_ALLOWED_HOSTS", "SSL_CERT_FILE", "SSL_CERT_DIR"} {
		if val, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+val)
		}
	}
	cmd.Stdin = bytes.NewReader(payload)
	var out bytes.Buffer
	cmd.Stdout = &out
	if cmd.Run() != nil || strings.TrimSpace(out.String()) != `{"ok":true}` {
		return errors.New("notification delivery failed")
	}
	return nil
}

// Test sends a single administrator-requested synthetic message.
func (q Queue) Test(ctx context.Context, user, qq, event string) error {
	if event == "" {
		event = "test"
	}
	v := samples()[event]
	if v == nil {
		return ErrConfig
	}
	c, e := q.load()
	if e != nil {
		return e
	}
	if c.URL == "" && len(c.Params) == 0 {
		return ErrMissing
	}
	if c.Provider == "gocqhttp" && !qqNumber.MatchString(qq) {
		return ErrConfig
	}
	if field := recipientFields[c.Provider]; field != "" && qq != "" {
		if c.Params == nil {
			c.Params = map[string]any{}
		}
		c.Params[field] = qq
	}
	v["username"] = user
	v["qq"] = qq
	v["event"] = event
	return q.send(ctx, c, v)
}

// Label removes raw ADB identifiers from public payloads, including older queued events.
func Label(name string, private ...string) string {
	name = strings.TrimSpace(name)
	if name == "" || net.ParseIP(name) != nil {
		return "Device"
	}
	if _, port, e := net.SplitHostPort(name); e == nil && port != "" {
		return "Device"
	}
	for _, value := range private {
		if strings.EqualFold(value, name) {
			return "Device"
		}
	}
	return name
}

// Offline queues one incident per eligible administrator or authorized viewer.
func (q Queue) Offline(id, name string, now int64) error {
	c, e := q.load()
	if e != nil || !c.Enabled || !slices.Contains(c.Events, "device_offline") {
		return e
	}
	var address string
	if e := q.DB.QueryRow("SELECT coalesce((SELECT address FROM devices WHERE id=?),'')", id).Scan(&address); e != nil {
		return e
	}
	data, _ := json.Marshal(map[string]string{"device": Label(name, id, address)})
	_, e = q.DB.Exec(`INSERT OR IGNORE INTO push_deliveries(event_key,username,event,data_json,created_at)
 SELECT ?||username,username,'device_offline',?,? FROM users u WHERE enabled=1 AND (expires_at IS NULL OR expires_at>?) AND
 (role='admin' OR EXISTS(SELECT 1 FROM user_devices d WHERE d.username=u.username AND d.device_id=? AND can_view=1))`, fmt.Sprintf("device_offline:%s:%d:", id, now), string(data), now, now, id)
	return e
}

// QueueALASError shares the inbox transaction so a retry cannot enqueue twice.
func (q Queue) QueueALASError(tx *sql.Tx, key, device, message string, now int64) error {
	c, err := q.loadFrom(tx)
	if err != nil || !c.Enabled || !slices.Contains(c.Events, "alas_error") {
		return err
	}
	data, _ := json.Marshal(map[string]string{"device": device, "message": message})
	_, err = tx.Exec(`INSERT OR IGNORE INTO push_deliveries(event_key,username,event,data_json,created_at)
 SELECT ?||username,username,'alas_error',?,? FROM users WHERE role='admin' AND enabled=1
 AND must_change_password=0 AND (expires_at IS NULL OR expires_at>?)`, key+":", string(data), now, now)
	return err
}

// Tick is called by one serial worker. It coalesces account events and retries a bounded batch.
func (q Queue) Tick(ctx context.Context, now int64) error {
	c, e := q.load()
	if e != nil || !c.Enabled {
		return e
	}
	if _, e = q.DB.Exec("DELETE FROM push_deliveries WHERE created_at<? OR username NOT IN (SELECT username FROM users)", now-90*86400); e != nil {
		return e
	}
	window, _ := strconv.Atoi(q.DB.Setting("expiry_reminder_days", "7"))
	for _, event := range c.Events {
		if !strings.HasPrefix(event, "account_") {
			continue
		}
		_, e = q.DB.Exec(`INSERT OR IGNORE INTO push_deliveries(event_key,username,event,data_json,created_at)
 SELECT ?||':'||username||':'||expires_at,username,?,json_object('expires_at',expires_at,'days',max(0,(expires_at-?+86399)/86400)),?
 FROM users WHERE enabled=1 AND expires_at IS NOT NULL AND (expires_at<=?)=? AND expires_at<=?`, event, event, now, now, now, event == "account_expired", now+int64(window)*86400)
		if e != nil {
			return e
		}
	}
	rows, e := q.DB.Query("SELECT id FROM push_deliveries WHERE state='pending' AND next_attempt_at<=? ORDER BY id LIMIT 8", now)
	if e != nil {
		return e
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if e = rows.Scan(&id); e != nil {
			rows.Close()
			return e
		}
		ids = append(ids, id)
	}
	if e = rows.Err(); e != nil {
		return e
	}
	rows.Close()
	for _, id := range ids {
		if e = q.deliver(ctx, c, now, id); e != nil {
			return e
		}
	}
	return nil
}

// deliver rechecks account state and expiration immediately before sending.
func (q Queue) deliver(ctx context.Context, c Config, now, id int64) error {
	var event, user, raw, qq string
	var created, expires int64
	var enabled, admin bool
	var attempts int
	e := q.DB.QueryRow(`SELECT event,p.username,data_json,p.created_at,attempts,u.qq,u.enabled,coalesce(u.expires_at,0),u.role='admin' AND u.must_change_password=0
 FROM push_deliveries p JOIN users u USING(username) WHERE p.id=? AND p.state='pending'`, id).Scan(&event, &user, &raw, &created, &attempts, &qq, &enabled, &expires, &admin)
	if errors.Is(e, sql.ErrNoRows) {
		return nil
	}
	if e != nil {
		return e
	}
	var d struct {
		Device, Message string
		Days            int
		Expires         int64 `json:"expires_at"`
	}
	skip := json.Unmarshal([]byte(raw), &d) != nil || !enabled || (qq == "" && c.Provider == "gocqhttp") || !slices.Contains(c.Events, event) || titles[event] == ""
	if event == "alas_error" {
		skip = skip || !admin || now-created > 3600 || expires > 0 && expires <= now || d.Message == ""
	} else if event == "device_offline" {
		skip = skip || now-created > 3600 || expires > 0 && expires <= now
		d.Device = Label(d.Device)
	} else {
		skip = skip || d.Expires != expires || event == "account_expiring" && now >= expires
	}
	if skip {
		_, e = q.DB.Exec("UPDATE push_deliveries SET state='skipped' WHERE id=?", id)
		return e
	}
	v := map[string]string{"title": titles[event], "event": event, "username": user, "qq": qq, "message": d.Device, "device": d.Device}
	if event == "alas_error" {
		v["message"] = d.Message
	}
	if d.Expires != 0 {
		v["days"] = strconv.Itoa(d.Days)
		v["expires_at"] = time.Unix(d.Expires, 0).UTC().Format("2006-01-02 15:04 UTC")
		v["message"] = v["days"] + " 天 · " + v["expires_at"]
	}
	state, next := "sent", int64(0)
	if e = q.send(ctx, c, v); e != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		state = "pending"
		if attempts >= 5 {
			state = "failed"
		}
		next = now + min(3600, int64(60)<<min(attempts, 6))
	}
	_, e = q.DB.Exec("UPDATE push_deliveries SET state=?,attempts=attempts+1,next_attempt_at=? WHERE id=?", state, next, id)
	return e
}
