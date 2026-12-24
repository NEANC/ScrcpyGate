package api

import (
	"context"
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"go.yaml.in/yaml/v3"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

const templateKey = "alas_push_template"

type pushSource struct {
	Name string `json:"config_name,omitempty"`
	Path string `json:"recipient_field,omitempty"`
}

var recipientPath = regexp.MustCompile(`^[A-Za-z_][A-Za-z_0-9]*(\.[A-Za-z_][A-Za-z_0-9]*){0,3}$`)

// templateSource reads only the source name and dotted recipient field from local storage.
func (s *Server) templateSource() pushSource {
	var source pushSource
	if json.Unmarshal([]byte(s.db.Setting(templateKey, "{}")), &source) != nil {
		return pushSource{}
	}
	return source
}

// pushBlock requires the ALAS error section before touching the configuration.
func pushBlock(ctx context.Context, c alas.Client, name string) (M, M, string) {
	result, _ := c.Do(ctx, "config", name, "", nil)
	data, ok := result["data"].(M)
	if !ok {
		data = result
	}
	section, _ := data["Alas"].(M)
	block, _ := section["Error"].(M)
	raw, ok := block["OnePushConfig"].(string)
	if !ok && block["OnePushConfig"] != nil {
		return nil, nil, ""
	}
	return data, block, strings.TrimSpace(raw)
}

// render merges YAML documents and replaces an existing recipient without storing the remote template.
func (source pushSource) render(ctx context.Context, c alas.Client, qq string) (string, bool) {
	if !recipientPath.MatchString(source.Path) {
		return "", false
	}
	_, block, raw := pushBlock(ctx, c, source.Name)
	if block == nil || len(raw) > 8192 {
		return "", false
	}
	dec := yaml.NewDecoder(strings.NewReader(raw))
	config := M{}
	for {
		var doc M
		e := dec.Decode(&doc)
		if e == io.EOF {
			break
		}
		if e != nil || doc == nil {
			return "", false
		}
		for k, v := range doc {
			config[k] = v
		}
	}
	provider, _ := config["provider"].(string)
	if provider == "" || provider == "null" {
		return "", false
	}
	fields := strings.Split(source.Path, ".")
	m := config
	for _, key := range fields[:len(fields)-1] {
		m, _ = m[key].(M)
	}
	key := fields[len(fields)-1]
	if _, ok := m[key]; !ok {
		return "", false
	}
	if qq == "" {
		return "", true
	}
	if provider == "gocqhttp" {
		n, e := strconv.ParseInt(qq, 10, 64)
		if e != nil {
			return "", false
		}
		m[key] = n
	} else {
		m[key] = qq
	}
	text, e := yaml.Marshal(config)
	return strings.TrimSpace(string(text)), e == nil
}

// pushTemplate verifies the remote mapping before publishing its field reference.
func (s *Server) pushTemplate(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		reply(w, 200, s.templateSource())
		return
	}
	var source pushSource
	if !body(w, r, &source) {
		return
	}
	if source.Name == "" {
		source = pushSource{}
	} else {
		source.Name = alas.Name(source.Name)
		source.Path = strings.TrimSpace(source.Path)
		v, e := s.runtimeSettings()
		if e != nil {
			fail(w, 503, "ALAS unavailable")
			return
		}
		if _, ok := source.render(r.Context(), v.activeClient(), ""); !ok {
			fail(w, 400, "Invalid ALAS template or recipient field")
			return
		}
	}
	raw, _ := json.Marshal(source)
	if s.db.Save(map[string]string{templateKey: string(raw)}) != nil {
		fail(w, 503, "ALAS unavailable")
		return
	}
	current(r).action = "alas_push_template_update"
	reply(w, 200, source)
}

// userConfigNames takes a snapshot before bulk removal so only affected configurations are considered.
func (s *Server) userConfigNames(user string) ([]string, error) {
	rows, e := s.db.Query("SELECT config_name FROM user_alas_configs WHERE username=?", user)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var name string
		if e = rows.Scan(&name); e != nil {
			return nil, e
		}
		out = append(out, name)
	}
	return out, rows.Err()
}

// syncTemplate preserves manual edits and the original recipient of a shared configuration.
func (s *Server) syncTemplate(ctx context.Context, user, name string, remove bool) M {
	skip := func(reason string) M { return M{"status": "skipped", "reason": reason} }
	failed := func(reason string) M { return M{"status": "error", "reason": reason} }
	key := "alas_push_managed:" + name
	ownerKey := "alas_push_recipient_user:" + name
	last := s.db.Setting(key, "")
	if remove && last == "" {
		return skip("not_managed")
	}
	snapshot := func() (int, string, string, error) {
		var n int
		var username, recipient string
		e := s.db.QueryRow(`SELECT count(*),coalesce(min(b.username),''),coalesce(min(u.qq),'') FROM user_alas_configs b JOIN users u USING(username) WHERE b.config_key=?`, strings.ToLower(name)).Scan(&n, &username, &recipient)
		return n, username, recipient, e
	}
	count, owner, qq, e := snapshot()
	if e != nil {
		return failed("setup_failed")
	}
	if remove {
		if count > 0 && (owner == user || s.db.Setting(ownerKey, "") != user) {
			return skip("shared_config")
		}
	} else {
		if count > 1 {
			return skip("shared_config")
		}
		if owner != user {
			return skip("binding_removed")
		}
		if qq == "" {
			remove = true
		}
	}
	if remove && last == "" {
		return skip("not_managed")
	}
	source := s.templateSource()
	if !remove && (source.Name == "" || strings.EqualFold(source.Name, name)) {
		return skip("no_template_or_source")
	}
	v, e := s.runtimeSettings()
	if e != nil {
		return failed("runtime_unavailable")
	}
	c := v.activeClient()
	rendered := "provider: null"
	if !remove {
		var ok bool
		rendered, ok = source.render(ctx, c, qq)
		if !ok {
			return failed("invalid_runtime_config")
		}
	}
	data, block, current := pushBlock(ctx, c, name)
	if block == nil {
		return failed("runtime_unavailable")
	}
	if (remove || current != "" && current != "provider: null") && storage.Digest(current) != last {
		return skip("manual_config_preserved")
	}
	if state := v.runtimeStatus(ctx, name); state["ok"] != true || state["status"] == "running" {
		return failed("runtime_rejected")
	}
	if n, u, q, e := snapshot(); e != nil || n != count || u != owner || q != qq {
		return skip("binding_changed")
	}
	block["OnePushConfig"] = rendered
	if result, _ := c.Do(ctx, "config", name, name, data); result == nil {
		return failed("runtime_rejected")
	}
	digest, status := storage.Digest(rendered), "applied"
	if remove {
		user = ""
		digest = ""
		status = "removed"
	}
	if s.db.Save(map[string]string{key: digest, ownerKey: user}) != nil {
		return failed("setup_failed")
	}
	return M{"status": status}
}

// syncTemplates reports partial failures without rolling back unrelated local permissions.
func (s *Server) syncTemplates(ctx context.Context, user string, names []string, remove bool) M {
	results := M{}
	status, reason := "skipped", ""
	for _, name := range names {
		v := s.syncTemplate(ctx, user, name, remove)
		results[name] = v
		if v["status"] == "error" {
			status = "error"
			reason = "partial_failure"
		} else if status != "error" {
			if v["reason"] == "manual_config_preserved" {
				reason = "manual_config_preserved"
			}
			if v["status"] == "applied" {
				status = "applied"
			}
		}
	}
	return M{"configs": results, "status": status, "reason": reason}
}
