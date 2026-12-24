package alas

import (
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	"regexp"
	"strings"
)

type grant struct {
	kind               string
	run, edit, blocked bool
	fields             map[string]bool
}

var restricted = regexp.MustCompile(`(?i)(?:^|[^a-z])(?:admin|management|manage|config[_ .-]?list|updater|self[_ .-]?update|check[_ .-]?update|remote[_ .-]?control|alas[_ .-]?settings)(?:$|[^a-z])|管理|配置列表|更新器|检查更新|远程控制|[Aa][Ll][Aa][Ss]\s*设置`)
var running = regexp.MustCompile(`(?i)(?:^|[^a-z])(?:start|run|stop|pause|resume|restart|deploy|task|job)(?:$|[^a-z])|启动|停止|开始|暂停|继续|重启|运行|执行`)
var editing = regexp.MustCompile(`(?i)(?:^|[^a-z])(?:save|update|edit|delete|create|set|config|settings)(?:$|[^a-z])|保存|应用|删除|新建|编辑|更新`)

// panelJSON rejects duplicate keys before interpreting event names, and bounds inspection work.
func panelJSON(raw []byte) (any, bool) {
	if len(raw) > 1<<20 || !jsontext.Value(raw).IsValid() {
		return nil, false
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if decoder.Decode(&value) != nil {
		return nil, false
	}
	nodes := 0
	var ok func(any, int) bool
	ok = func(v any, depth int) bool {
		nodes++
		if depth > 128 || nodes > 20000 {
			return false
		}
		switch x := v.(type) {
		case []any:
			for _, item := range x {
				if !ok(item, depth+1) {
					return false
				}
			}
		case Payload:
			for _, item := range x {
				if !ok(item, depth+1) {
					return false
				}
			}
		}
		return true
	}
	return value, ok(value, 0)
}

// textField accepts only actual string identifiers.
func textField(m Payload, k string) string { v, _ := m[k].(string); return v }

// denied applies the selected configuration and hidden navigation rules in both directions.
func (p *Panel) denied(k string, s string) bool {
	k = strings.ToLower(k)
	switch k {
	case "config", "config_name", "config_key", "instance", "instance_name":
		return !strings.EqualFold(s, p.Name)
	case "config_list", "configs", "config_names", "configlist", "admin", "manage", "management":
		return true
	}
	if p.Admin {
		return false
	}
	if restricted.MatchString(k) || restricted.MatchString(s) {
		return true
	}
	switch k {
	case "task", "page", "menu", "route", "label", "title", "name", "value", "text", "scope", "content", "style", "path", "action", "command", "event", "type", "key":
		v := strings.ToLower(strings.TrimSpace(s))
		if v == "alas" || v == "配置" || v == "config" || v == "configs" || v == "update" || v == "remote" {
			return true
		}
		for _, f := range p.Hidden {
			if name := f["key"]; name != "" && (strings.EqualFold(s, name) || strings.Contains(s, "--menu-"+name+"--")) {
				return true
			}
			if label := f["match"]; label != "" && strings.Join(strings.Fields(s), "") == label {
				return true
			}
		}
	}
	return false
}

// remember makes restrictions sticky when a downstream ID is reused.
func (p *Panel) remember(id string, g grant) bool {
	if id == "" || len(id) > 512 {
		return false
	}
	if p.registered == nil {
		p.registered = map[string]grant{}
	}
	old, exists := p.registered[id]
	if !exists && len(p.registered) >= 16384 {
		return false
	}
	g.blocked = g.blocked || old.blocked || exists && old.kind != g.kind
	g.run = g.run || old.run
	g.edit = g.edit || old.edit
	p.registered[id] = g
	return true
}

// inspect classifies a button together with its children before registering its callback.
func (p *Panel) inspect(v any, strip, hidden bool) (any, grant, bool) {
	g := grant{blocked: hidden}
	switch x := v.(type) {
	case []any:
		keep := x[:0]
		for _, item := range x {
			val, sub, ok := p.inspect(item, strip, hidden)
			if !ok {
				return nil, g, false
			}
			if !sub.blocked {
				keep = append(keep, val)
			}
			g.blocked = g.blocked || sub.blocked
			g.run = g.run || sub.run
			g.edit = g.edit || sub.edit
		}
		return keep, g, true
	case Payload:
		var nested bool
		style := textField(x, "style")
		if strings.Contains(style, "--aside-") && !strings.Contains(style, "--aside-"+p.Name+"--") {
			g.blocked = true
		}
		if strings.Contains(strings.ToLower(textField(x, "scope")), "aside") || textField(x, "color") == "aside" {
			if label := textField(x, "label"); label != "" && !strings.EqualFold(label, p.Name) {
				g.blocked = true
			}
			buttons, _ := x["buttons"].([]any)
			for _, row := range buttons {
				m, _ := row.(Payload)
				if label := textField(m, "label"); label != "" && !strings.EqualFold(label, p.Name) {
					g.blocked = true
				}
			}
		}
		for key, item := range x {
			k := strings.ToLower(key)
			s, _ := item.(string)
			g.blocked = g.blocked || p.denied(k, s)
			if k != "callback_id" && k != "click_callback_id" && k != "task_id" && k != "config" && k != "config_name" {
				g.run = g.run || running.MatchString(s)
				g.edit = g.edit || editing.MatchString(s)
			}
		}
		for key, item := range x {
			switch item.(type) {
			case []any, Payload:
				val, sub, ok := p.inspect(item, strip, g.blocked)
				if !ok {
					return nil, g, false
				}
				nested = nested || sub.blocked
				g.run = g.run || sub.run
				g.edit = g.edit || sub.edit
				if strip {
					if _, list := item.([]any); !list && sub.blocked {
						delete(x, key)
					} else {
						x[key] = val
					}
				}
			}
		}
		if !strip {
			g.blocked = g.blocked || nested
			return x, g, true
		}
		for _, key := range []string{"callback_id", "click_callback_id"} {
			if id := textField(x, key); id != "" {
				g.kind = "callback"
				g.blocked = g.blocked || nested
				if !p.remember(id, g) {
					return nil, g, false
				}
			}
		}
		spec, _ := x["spec"].(Payload)
		switch textField(x, "command") {
		case "pin_onchange":
			if id := textField(spec, "callback_id"); id != "" && !p.remember(id, grant{kind: "callback", edit: true, blocked: g.blocked || nested}) {
				return nil, g, false
			}
		case "pin_value", "pin_wait", "run_script", "input_group":
			id := textField(x, "task_id")
			if id != "" {
				reg := grant{kind: "yield", blocked: g.blocked || nested}
				if x["command"] == "input_group" {
					reg.kind = "input"
					reg.fields = map[string]bool{}
					inputs, _ := spec["inputs"].([]any)
					for _, row := range inputs {
						m, _ := row.(Payload)
						if name := textField(m, "name"); name != "" && !p.denied("name", name) {
							reg.fields[name] = true
						}
					}
				}
				if !p.remember(id, reg) {
					return nil, g, false
				}
			}
		}
		return x, g, true
	case string:
		g.run = running.MatchString(x)
		g.edit = editing.MatchString(x)
		if !p.Admin && restricted.MatchString(x) {
			g.blocked = true
		}
	}
	return v, g, true
}

// Downstream exposes only visible controls, and scrubs ADB addresses from all strings.
func (p *Panel) Downstream(raw []byte) ([]byte, bool) {
	if string(raw) == "ping" || string(raw) == "pong" {
		return raw, true
	}
	value, ok := panelJSON(raw)
	if !ok {
		return nil, false
	}
	v, g, ok := p.inspect(value, true, false)
	if !ok {
		return nil, false
	}
	if _, list := v.([]any); !list && g.blocked {
		return []byte("[]"), true
	}
	out, e := json.Marshal(v)
	if !p.Admin {
		out = addressText.ReplaceAll(out, []byte("已隐藏"))
	}
	return out, e == nil
}

// Upstream permits only actions registered on this connection and fields declared for that task.
func (p *Panel) Upstream(raw []byte) bool {
	if string(raw) == "ping" || string(raw) == "pong" {
		return true
	}
	value, ok := panelJSON(raw)
	if !ok {
		return false
	}
	m, ok := value.(Payload)
	if !ok {
		return false
	}
	g, ok := p.registered[textField(m, "task_id")]
	if !ok || g.blocked || g.run && !p.Run || g.edit && !p.Edit {
		return false
	}
	_, observed, ok := p.inspect(value, false, false)
	if !ok || observed.blocked || observed.run && !p.Run || observed.edit && !p.Edit {
		return false
	}
	switch textField(m, "event") {
	case "callback":
		return g.kind == "callback"
	case "js_yield":
		return g.kind == "yield"
	case "from_cancel":
		return g.kind == "input"
	case "from_submit", "input_event":
		data, ok := m["data"].(Payload)
		if !ok || g.kind != "input" || !p.Edit {
			return false
		}
		if m["event"] == "input_event" {
			ev := textField(data, "event_name")
			return (ev == "change" || ev == "blur") && g.fields[textField(data, "name")]
		}
		for k := range data {
			if !g.fields[k] {
				return false
			}
		}
		return true
	}
	return false
}
