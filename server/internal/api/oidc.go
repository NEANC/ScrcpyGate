package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/auth"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const flowCookie = "__Host-oidc"
const flowTTL = 5 * time.Minute

type oidcLogin struct {
	issuer, base, mode string
	oauth              oauth2.Config
	client             http.Client
	discovery          sync.Mutex
	verifier           *oidc.IDTokenVerifier
	mu                 sync.Mutex
	pending            map[string]oidcFlow
}

type oidcFlow struct {
	session, nonce, verifier string
	expires                  time.Time
}

// newOIDC never makes the local login depend on an external service being reachable.
func newOIDC(c *config.Config) *oidcLogin {
	issuer := c.String("OIDC_ISSUER", "")
	clientID := c.String("OIDC_CLIENT_ID", "")
	secret, err := config.Secret("OIDC_CLIENT_SECRET")
	if issuer == "" && clientID == "" && secret == "" && err == nil {
		return nil
	}
	base := strings.TrimSuffix(c.String("PUBLIC_BASE_URL", ""), "/")
	if err != nil || secret == "" || clientID == "" || !secureURL(issuer, false) || !secureURL(base, true) {
		slog.Warn("OIDC disabled: check HTTPS PUBLIC_BASE_URL, OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET")
		return nil
	}
	public, _ := url.Parse(base)
	base = canonicalOrigin(public.Scheme, public.Host)
	mode := "manual"
	if c.Bool("OIDC_AUTO_LOGIN", false) {
		mode = "auto"
	}
	return &oidcLogin{issuer: issuer, base: base, mode: mode,
		oauth:   oauth2.Config{ClientID: clientID, ClientSecret: secret, Scopes: []string{oidc.ScopeOpenID}, RedirectURL: base + "/auth/oidc/callback"},
		client:  http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		pending: make(map[string]oidcFlow)}
}

// secureURL requires a fixed HTTPS origin for the callback and permits issuer paths.
func secureURL(raw string, origin bool) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && !strings.ContainsAny(raw, "?#") && (!origin || u.Path == "")
}

// discover caches only successful discovery, so temporary outages can be retried.
func (o *oidcLogin) discover(ctx context.Context) error {
	o.discovery.Lock()
	defer o.discovery.Unlock()
	if o.verifier != nil {
		return nil
	}
	provider, err := oidc.NewProvider(oidc.ClientContext(ctx, &o.client), o.issuer)
	if err != nil {
		return err
	}
	var doc struct {
		Keys string `json:"jwks_uri"`
	}
	ep := provider.Endpoint()
	if provider.Claims(&doc) != nil || !secureURL(doc.Keys, false) || !secureURL(ep.AuthURL, false) || !secureURL(ep.TokenURL, false) {
		return errors.New("invalid OIDC endpoints")
	}
	o.oauth.Endpoint = ep
	o.verifier = provider.Verifier(&oidc.Config{ClientID: o.oauth.ClientID})
	return nil
}

// begin keeps the PKCE verifier and nonce on the server and binds state to one browser.
func (o *oidcLogin) begin(w http.ResponseWriter, r *http.Request) {
	if o.discover(r.Context()) != nil {
		fail(w, 503, "OIDC discovery unavailable")
		return
	}
	state, browser := storage.Token(32), storage.Token(32)
	flow := oidcFlow{session: current(r).Hash, nonce: storage.Token(32), verifier: oauth2.GenerateVerifier(), expires: time.Now().Add(flowTTL)}
	o.mu.Lock()
	now := time.Now()
	for k, v := range o.pending {
		if now.After(v.expires) {
			delete(o.pending, k)
		}
	}
	if len(o.pending) >= 1024 {
		o.mu.Unlock()
		fail(w, 429, "too many pending logins")
		return
	}
	o.pending[storage.Digest(browser+"."+state)] = flow
	o.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: flowCookie, Value: browser, Path: "/", MaxAge: int(flowTTL.Seconds()), HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode})
	reply(w, 200, M{"url": o.oauth.AuthCodeURL(state, oidc.Nonce(flow.nonce), oauth2.S256ChallengeOption(flow.verifier))})
}

// exchange consumes state before contacting the provider, even for canceled requests.
func (o *oidcLogin) exchange(w http.ResponseWriter, r *http.Request, code, state, issuer string) (auth.Identity, bool) {
	browser, err := r.Cookie(flowCookie)
	if err != nil || state == "" {
		return auth.Identity{}, false
	}
	key := storage.Digest(browser.Value + "." + state)
	o.mu.Lock()
	flow, ok := o.pending[key]
	delete(o.pending, key)
	o.mu.Unlock()
	if !ok {
		return auth.Identity{}, false
	}
	http.SetCookie(w, &http.Cookie{Name: flowCookie, Path: "/", MaxAge: -1, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
	if code == "" || flow.session != current(r).Hash || time.Now().After(flow.expires) || issuer != "" && issuer != o.issuer {
		return auth.Identity{}, false
	}
	ctx, cancel := context.WithTimeout(oidc.ClientContext(r.Context(), &o.client), 10*time.Second)
	defer cancel()
	token, err := o.oauth.Exchange(ctx, code, oauth2.VerifierOption(flow.verifier))
	if err != nil {
		return auth.Identity{}, false
	}
	raw, _ := token.Extra("id_token").(string)
	id, err := o.verifier.Verify(ctx, raw)
	if err != nil || id.Issuer != o.issuer || id.Nonce != flow.nonce || id.Subject == "" || len(id.Subject) > 255 {
		return auth.Identity{}, false
	}
	var claims struct {
		Party string `json:"azp"`
	}
	if id.Claims(&claims) != nil || (len(id.Audience) > 1 || claims.Party != "") && claims.Party != o.oauth.ClientID {
		return auth.Identity{}, false
	}
	return auth.Identity{Issuer: id.Issuer, ClientID: o.oauth.ClientID, Subject: id.Subject}, true
}
