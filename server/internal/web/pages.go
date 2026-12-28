// Package web serves the existing HTML documents and their per-request configuration.
package web

import (
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"html"
	"html/template"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

//go:embed pages.json
var manifest []byte

type Pages struct {
	Endpoints json.RawMessage
	Scripts   map[string][]string
	Routes    map[string]string
	Favicon   string
	cfg       *config.Config
	Version   string
	templates map[string]string
}

var asset = regexp.MustCompile(`(?:\.\./|\./|/)(?:static/)?((?:shared|vendor|css)/[^"'\s?<>]+)(?:\?v=[a-zA-Z0-9_-]+)?`)
var inline = regexp.MustCompile(`<script([^>]*)>`)
var remember = regexp.MustCompile(`(?s)<label class="login-remember">.*?</label>`)

// adminPage identifies the routes that require both the shared layout and administrator access.
func adminPage(file string) bool {
	return file != "login.html" && file != "mirror.html"
}

// pageHTML assembles the trusted page templates once at startup, before asset hashing.
func pageHTML(dir, file, version string) (string, error) {
	path := filepath.Join(dir, file)
	if !adminPage(file) {
		b, err := os.ReadFile(path)
		return string(b), err
	}
	layout, err := template.ParseFiles(filepath.Join(dir, "admin-shell.html"), path)
	if err != nil {
		return "", err
	}
	var body strings.Builder
	err = layout.Execute(&body, struct{ Page, Version string }{strings.TrimSuffix(file, ".html"), version})
	return body.String(), err
}

// Load resolves each referenced static asset once and preserves its cache-busting version.
func Load(root string, c *config.Config) (*Pages, error) {
	p := &Pages{cfg: c, templates: map[string]string{}}
	if e := json.Unmarshal(manifest, p); e != nil {
		return nil, e
	}
	v, e := os.ReadFile(filepath.Join(root, "VERSION"))
	if e != nil {
		return nil, e
	}
	p.Version = html.EscapeString(strings.TrimSpace(string(v)))
	if p.Version != "dev" {
		p.Version = "v" + strings.TrimPrefix(p.Version, "v")
	}
	hashes := map[string]string{}
	for file, assets := range p.Scripts {
		b, e := pageHTML(filepath.Join(root, "static", "pages"), file, p.Version)
		if e != nil {
			return nil, e
		}
		body := strings.Replace(b, "</head>", "<!--sg-config-->"+strings.Join(assets, "")+"</head>", 1)
		p.templates[file] = asset.ReplaceAllStringFunc(body, func(path string) string {
			name := asset.FindStringSubmatch(path)[1]
			if hashes[name] == "" {
				data, err := os.ReadFile(filepath.Join(root, "static", name))
				if err != nil {
					e = err
					return path
				}
				h := sha256.Sum256(data)
				hashes[name] = fmt.Sprintf("%x", h[:6])
			}
			return "/static/" + name + "?v=" + hashes[name]
		})
		if e != nil {
			return nil, e
		}
	}
	return p, nil
}

// Serve enforces page visibility independently of API authorization.
func (p *Pages) Serve(w http.ResponseWriter, r *http.Request, role, csrf string, mustChange bool) {
	file := p.Routes[r.URL.Path]
	if file == "login.html" && role != "" {
		http.Redirect(w, r, "/", 302)
		return
	}
	if file != "login.html" && role == "" {
		http.Redirect(w, r, "/login", 302)
		return
	}
	if adminPage(file) {
		if mustChange {
			http.Redirect(w, r, "/mirror?password_change=1", 302)
			return
		}
		if role != "admin" {
			http.Redirect(w, r, "/", 302)
			return
		}
	}
	if file == "quality.html" {
		if dest := map[string]string{"login": "/site#login", "sessions": "/security#sessions", "logs": "/logs#maintenance"}[r.URL.Query().Get("group")]; dest != "" {
			http.Redirect(w, r, dest, 302)
			return
		}
	}
	body := p.templates[file]
	if file == "login.html" {
		if p.cfg.Bool("show_version", true) {
			body = strings.ReplaceAll(body, "© ScrcpyGate", "© ScrcpyGate · "+p.Version)
		}
		body = strings.ReplaceAll(body, "ScrcpyGate", html.EscapeString(p.cfg.String("site_title", "ScrcpyGate")))
		if notice := p.cfg.String("login_notice", ""); notice != "" {
			body = strings.Replace(body, "</h1>", `</h1><p class="login-notice">`+html.EscapeString(notice)+"</p>", 1)
		}
		if !p.cfg.Bool("REMEMBER_ENABLED", true) {
			body = remember.ReplaceAllString(body, "")
		}
	}
	lang := r.Header.Get("Accept-Language")
	if cookie, e := r.Cookie("scrcpygate_locale"); e == nil {
		lang = cookie.Value
	}
	locale := "zh-CN"
	if strings.HasPrefix(strings.ToLower(lang), "en") {
		locale = "en-US"
	}
	cfg, _ := json.Marshal(map[string]any{"baseUrl": "", "locale": locale, "endpoints": p.Endpoints})
	nonce := storage.Token(16)
	prefix := ""
	if csrf != "" {
		prefix = `<meta name="csrf-token" content="` + html.EscapeString(csrf) + `">`
	}
	prefix += "<script>window.ScrcpyGateConfig = " + string(cfg) + ";</script>"
	// The configuration must precede the deferred page scripts.
	body = strings.Replace(body, "<!--sg-config-->", prefix, 1)
	body = inline.ReplaceAllStringFunc(body, func(tag string) string {
		if strings.Contains(tag, " src=") {
			return tag
		}
		return strings.TrimSuffix(tag, ">") + ` nonce="` + nonce + `">`
	})
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'nonce-"+nonce+"'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
	fmt.Fprint(w, body)
}
