// Package web serves the Vue build with request-specific session and site settings.
package web

import (
	"embed"
	"encoding/json"
	"errors"
	"html/template"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
)

//go:embed dist/manifest.json all:dist/assets
var bundle embed.FS

var Routes = []string{"/login", "/", "/mirror", "/admin", "/devices", "/users", "/quality", "/site", "/mirror-admin", "/alas", "/security", "/logs", "/push"}

const Favicon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#235de5"/><path d="M24 47H14V17H50V47H40M32 49V26M23 35L32 26L41 35" fill="none" stroke="white" stroke-width="5" stroke-linejoin="round"/></svg>`

type entry struct {
	File string
	CSS  []string
}
type Pages struct {
	Version string
	cfg     *config.Config
	main    entry
}

var shell = template.Must(template.New("app").Parse(`<!doctype html>
<html lang="{{.Site.locale}}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="csrf-token" content="{{.CSRF}}">
<title>{{.Site.title}}</title>
<link rel="icon" href="/favicon.ico" type="image/svg+xml">
{{range .Main.CSS}}<link rel="stylesheet" href="/static/{{.}}">{{end}}
<script nonce="{{.Nonce}}">window.ScrcpyGateConfig = {{.Site}};</script>
<script type="module" src="/static/{{.Main.File}}"></script>
</head>
<body><div id="app"></div></body>
</html>`))

// Load resolves the Vite entry against the embedded files before accepting traffic.
func Load(root string, cfg *config.Config) (*Pages, error) {
	version, err := os.ReadFile(filepath.Join(root, "VERSION"))
	if err != nil {
		return nil, err
	}
	raw, err := bundle.ReadFile("dist/manifest.json")
	if err != nil {
		return nil, err
	}
	var manifest map[string]entry
	if err = json.Unmarshal(raw, &manifest); err != nil {
		return nil, err
	}
	p := &Pages{cfg: cfg, Version: strings.TrimSpace(string(version)), main: manifest["src/main.ts"]}
	if p.Version != "dev" {
		p.Version = "v" + strings.TrimPrefix(p.Version, "v")
	}
	if p.main.File == "" || len(p.main.CSS) == 0 {
		return nil, errors.New("incomplete Vue build: run npm --prefix frontend run build")
	}
	for _, file := range append([]string{p.main.File}, p.main.CSS...) {
		if _, err := fs.Stat(bundle, "dist/"+file); err != nil {
			return nil, err
		}
	}
	return p, nil
}

// Asset exposes only immutable files within Vite's flat asset directory.
func Asset(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/static/assets/")
	if !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "/\\:") {
		http.NotFound(w, r)
		return
	}
	path := "dist/assets/" + name
	if _, err := fs.Stat(bundle, path); err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFileFS(w, r, bundle, path)
}

// Serve checks page visibility before exposing the current session to Vue.
func (p *Pages) Serve(w http.ResponseWriter, r *http.Request, role, csrf string, mustChange bool) {
	path := r.URL.Path
	if path == "/login" && role != "" {
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}
	if path != "/login" && role == "" {
		http.Redirect(w, r, "/login", http.StatusFound)
		return
	}
	if path != "/login" && path != "/" && path != "/mirror" {
		if mustChange {
			http.Redirect(w, r, "/mirror?password_change=1", http.StatusFound)
			return
		}
		if role != "admin" {
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
	}
	if path == "/quality" {
		if dest := map[string]string{"login": "/site#login", "sessions": "/security#sessions", "logs": "/logs#maintenance"}[r.URL.Query().Get("group")]; dest != "" {
			http.Redirect(w, r, dest, http.StatusFound)
			return
		}
	}
	nonce := storage.Token(16)
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'nonce-"+nonce+"'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
	shell.Execute(w, struct {
		Main        entry
		Site        map[string]any
		CSRF, Nonce string
	}{p.main, p.Site(r), csrf, nonce})
}

// Site shares only the public login metadata that also appears in the Vue shell.
func (p *Pages) Site(r *http.Request) map[string]any {
	lang := r.Header.Get("Accept-Language")
	if cookie, e := r.Cookie("scrcpygate_locale"); e == nil {
		lang = cookie.Value
	}
	locale := "zh-CN"
	if strings.HasPrefix(strings.ToLower(lang), "en") {
		locale = "en-US"
	}
	site := map[string]any{
		"title": p.cfg.String("site_title", "ScrcpyGate"), "locale": locale,
		"remember": p.cfg.Bool("REMEMBER_ENABLED", true), "notice": p.cfg.String("login_notice", ""), "version": "",
	}
	if p.cfg.Bool("show_version", true) {
		site["version"] = p.Version
	}
	return site
}
