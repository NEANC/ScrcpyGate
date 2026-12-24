package alas

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"html"
	"io"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"

	xhtml "golang.org/x/net/html"
)

//go:embed panel/*
var panelUI embed.FS

// FeatureCatalog returns the same fixed task and navigation lists used by the admin UI.
func FeatureCatalog(visibility bool) json.RawMessage {
	name := "panel/features.json"
	if visibility {
		name = "panel/visibility.json"
	}
	raw, _ := panelUI.ReadFile(name)
	return raw
}

// NewPanel starts a new, empty capability registry for each native browser tab.
func NewPanel(name, device, context string, run, edit, admin bool) *Panel {
	p := &Panel{Name: name, Device: device, Context: context, Run: run, Edit: edit, Admin: admin}
	if !admin {
		raw, _ := panelUI.ReadFile("panel/hidden.json")
		if e := json.Unmarshal(raw, &p.Hidden); e != nil {
			panic(e)
		}
	}
	return p
}

// Panel holds one tab's selected configuration and its issued PyWebIO capability IDs.
type Panel struct {
	Name, Device, Context string
	Run, Edit, Admin      bool
	Hidden                []map[string]string
	registered            map[string]grant
}

// Shell reuses the native shell's translations, loading states, buttons and mobile layout.
func (p *Panel) Shell(source, lang string) string {
	locale := "zh-CN"
	message := "仅显示当前绑定的配置"
	if strings.HasPrefix(strings.ToLower(lang), "en") {
		locale = "en-US"
		message = "Showing the selected configuration"
	}
	if p.Admin {
		message = "ScrcpyGate"
	}
	data, _ := panelUI.ReadFile("panel/shell-" + locale + ".html")
	return strings.NewReplacer("SG_URL", html.EscapeString(source), "SG_TITLE", "ALAS · "+html.EscapeString(p.Name), "SG_MESSAGE", message).Replace(string(data))
}

// Query supplies only public selectors to the child page.
func (p *Panel) Query() url.Values {
	q := url.Values{"config": {p.Name}}
	if p.Device != "" {
		q.Set("device_id", p.Device)
	}
	if p.Context != "" {
		q.Set("sg_ctx", p.Context)
	}
	return q
}

var addressText = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\b`)
var pywebioCDN = regexp.MustCompile(`/PyWebIO-assets@[^/]+/((?:js|css|image|codemirror)/.+)$`)

// assetURL pins native resource requests to the same gateway and device context.
func (p *Panel) assetURL(raw string) string {
	u, e := url.Parse(raw)
	if e != nil || raw == "" || strings.HasPrefix(raw, "#") {
		return raw
	}
	if u.Host != "" || u.Scheme != "" {
		match := pywebioCDN.FindStringSubmatch(u.Path)
		if len(match) == 0 {
			return raw
		}
		u = &url.URL{Path: "/" + match[1]}
	}
	u.Path = "/alas/embed/proxy" + path.Clean("/"+strings.TrimPrefix(u.Path, "/alas/embed/proxy"))
	u.RawPath = ""
	q := u.Query()
	for k, v := range p.Query() {
		q[k] = v
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// HTML injects before any upstream code runs, preserving script bodies and the original document structure.
func (p *Panel) HTML(body []byte) ([]byte, error) {
	source, _ := panelUI.ReadFile("panel/child.html")
	literal := func(v any) string { data, _ := json.Marshal(v); return string(data) }
	features := "[]"
	if len(p.Hidden) > 0 {
		features = literal(p.Hidden)
	}
	inject := strings.NewReplacer(`"SG_CONFIG"`, literal(p.Name), `"SG_DEVICE"`, literal(p.Device), `"SG_CONTEXT"`, literal(p.Context), "SG_FEATURES", features,
		"var readOnly = false;", "var readOnly = "+strconv.FormatBool(!p.Edit)+";", "var canRun = true;", "var canRun = "+strconv.FormatBool(p.Run)+";").Replace(string(source))
	if !p.Admin {
		body = addressText.ReplaceAll(body, []byte("已隐藏"))
	}
	tokens := xhtml.NewTokenizer(bytes.NewReader(body))
	var out bytes.Buffer
	injected := false
	for {
		typ := tokens.Next()
		if typ == xhtml.ErrorToken {
			if tokens.Err() != io.EOF {
				return nil, tokens.Err()
			}
			if !injected {
				return nil, errors.New("invalid ALAS document")
			}
			return out.Bytes(), nil
		}
		if typ != xhtml.StartTagToken && typ != xhtml.SelfClosingTagToken {
			out.Write(tokens.Raw())
			continue
		}
		token := tokens.Token()
		if token.Data == "base" {
			continue
		}
		for i, attr := range token.Attr {
			if attr.Key == "href" || attr.Key == "src" || attr.Key == "action" || attr.Key == "poster" {
				token.Attr[i].Val = p.assetURL(attr.Val)
			}
		}
		if !injected && (token.Data == "script" || token.Data == "body") {
			injected = true
			out.WriteString(inject)
		}
		out.WriteString(token.String())
		if !injected && token.Data == "head" {
			injected = true
			out.WriteString(inject)
		}
	}
}
