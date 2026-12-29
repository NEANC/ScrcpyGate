package api

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"golang.org/x/oauth2"
)

// TestLocalOnly requires explicit, complete HTTPS configuration before offering SSO.
func TestLocalOnly(t *testing.T) {
	for _, tc := range []struct{ public, issuer, client, secret string }{
		{}, {"https://gate.example", "http://id.example", "gate", "test-only"},
		{"https://gate.example", "https://id.example", "gate", ""},
		{"http://gate.example", "https://id.example", "gate", "test-only"},
	} {
		t.Setenv("OIDC_ISSUER", tc.issuer)
		t.Setenv("OIDC_CLIENT_ID", tc.client)
		t.Setenv("OIDC_CLIENT_SECRET", tc.secret)
		t.Setenv("OIDC_AUTO_LOGIN", "true")
		s, _ := fixtureAt(t, tc.public)
		w := call(s, "GET", "/api/auth/challenge?status=1", "", "", "")
		if w.Code != 200 || strings.Contains(w.Body.String(), "oidc") {
			t.Fatal("unexpected OIDC option", w.Body)
		}
		if w = call(s, "POST", "/api/auth/oidc/start", "", "", ""); w.Code != 404 {
			t.Fatal("unexpected OIDC route", w.Code)
		}
	}
}

// TestOIDCFlow drives the router against a real TLS discovery, token and signing key service.
func TestOIDCFlow(t *testing.T) {
	const gate = "https://gate.example"
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.ES256, Key: key}, nil)
	if err != nil {
		t.Fatal(err)
	}
	authRequests := make(chan url.Values, 1)
	idp := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		issuer := "https://" + r.Host
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			reply(w, 200, M{"issuer": issuer, "authorization_endpoint": issuer + "/auth", "token_endpoint": issuer + "/token",
				"jwks_uri": issuer + "/keys", "id_token_signing_alg_values_supported": []string{"ES256"}})
		case "/keys":
			reply(w, 200, jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &key.PublicKey}}})
		case "/token":
			var nonce string
			select {
			case authRequest := <-authRequests:
				if oauth2.S256ChallengeFromVerifier(r.FormValue("code_verifier")) != authRequest.Get("code_challenge") {
					t.Error("PKCE mismatch")
				}
				nonce = authRequest.Get("nonce")
			default:
				t.Error("unexpected token exchange")
				w.WriteHeader(400)
				return
			}
			if r.FormValue("redirect_uri") != gate+"/auth/oidc/callback" {
				t.Error("redirect mismatch")
			}
			claims := M{"iss": issuer, "sub": "external", "preferred_username": "admin", "aud": "gate", "iat": time.Now().Unix(),
				"exp": time.Now().Add(time.Minute).Unix(), "nonce": nonce}
			code := r.FormValue("code")
			if code == "expired" {
				claims["exp"] = time.Now().Add(-time.Minute).Unix()
			} else if code != "good" {
				claims[code] = "wrong"
			}
			payload, _ := json.Marshal(claims)
			signature, _ := signer.Sign(payload)
			token, _ := signature.CompactSerialize()
			if code == "signature" {
				token += "invalid"
			}
			reply(w, 200, M{"access_token": "unused", "token_type": "Bearer", "id_token": token})
		default:
			t.Error("unexpected upstream request", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer idp.Close()
	t.Setenv("OIDC_ISSUER", idp.URL)
	t.Setenv("OIDC_CLIENT_ID", "gate")
	t.Setenv("OIDC_CLIENT_SECRET", "test-only")
	t.Setenv("OIDC_AUTO_LOGIN", "true")
	s, db := fixtureAt(t, gate+":443/")
	s.oidc.client.Transport = idp.Client().Transport
	sid, csrf := adminSession(t, s)
	post := func(method, path, data, session, key string, cookie *http.Cookie) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, gate+path, strings.NewReader(data))
		r.Header.Set("Origin", gate)
		r.Header.Set("X-CSRF-Token", key)
		if session != "" {
			r.AddCookie(&http.Cookie{Name: s.cookie, Value: session})
		}
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w
	}
	const account = "/api/account/oidc"
	const password = `{"current_password":"demo-login-password"}`
	const start = "/api/auth/oidc/start"
	const finish = "/api/auth/oidc/finish"
	option := func() bool {
		w := post("GET", "/api/auth/challenge?status=1", "", "", "", nil)
		return strings.Contains(w.Body.String(), `"oidc":"auto"`)
	}
	if !option() {
		t.Fatal("missing auto login")
	}
	if w := post("POST", account, password, sid, "", nil); w.Code != 400 {
		t.Fatal("missing CSRF", w.Code)
	}
	if w := post("POST", account, `{"current_password":"wrong"}`, sid, csrf, nil); w.Code != 403 {
		t.Fatal("missing password confirmation", w.Code)
	}
	begin := func(bind bool) (url.Values, *http.Cookie) {
		t.Helper()
		var w *httptest.ResponseRecorder
		if bind {
			w = post("POST", account, password, sid, csrf, nil)
		} else {
			w = post("POST", start, "", "", "", nil)
		}
		var data struct{ URL string }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &data) != nil || strings.Contains(data.URL, "test-only") {
			t.Fatal("start", w.Code, w.Body)
		}
		location, err := url.Parse(data.URL)
		if err != nil {
			t.Fatal(err)
		}
		q := location.Query()
		if q.Get("state") == "" || q.Get("nonce") == "" || q.Get("code_challenge_method") != "S256" || q.Get("client_id") != "gate" {
			t.Fatal("invalid authorization request")
		}
		cookie := w.Result().Cookies()[0]
		if !cookie.Secure || !cookie.HttpOnly || cookie.MaxAge <= 0 {
			t.Fatal("insecure temporary cookie")
		}
		return q, cookie
	}
	complete := func(q url.Values, cookie *http.Cookie, session, code string, exchange bool, want int) *httptest.ResponseRecorder {
		t.Helper()
		if exchange {
			authRequests <- q
		}
		b, _ := json.Marshal(M{"code": code, "state": q.Get("state")})
		w := post("POST", finish, string(b), session, "", cookie)
		if w.Code != want || len(authRequests) != 0 {
			t.Fatal(code, "expected", want, "got", w.Code, w.Body)
		}
		return w
	}
	q, cookie := begin(false)
	complete(q, nil, "", "good", false, 400)
	complete(url.Values{"state": {"wrong"}}, cookie, "", "good", false, 400)
	complete(q, cookie, "", "good", true, 403) // A matching username must not grant access.
	complete(q, cookie, "", "good", false, 400)
	q, cookie = begin(true)
	complete(q, cookie, "", "good", false, 400)
	q, cookie = begin(true)
	if w := complete(q, cookie, sid, "", false, 400); !strings.Contains(w.Body.String(), "OIDC_LINK_FAILED") {
		t.Fatal("link cancellation should keep the local session", w.Body)
	}
	q, cookie = begin(true)
	complete(q, cookie, sid, "good", true, 200)
	q, cookie = begin(true)
	complete(q, cookie, sid, "good", true, 409)
	for _, code := range []string{"nonce", "iss", "aud", "signature", "azp", "expired"} {
		q, cookie = begin(false)
		complete(q, cookie, "", code, true, 400)
	}
	q, cookie = begin(false)
	w := complete(q, cookie, "", "good", true, 200)
	var login string
	for _, c := range w.Result().Cookies() {
		if c.Name == s.cookie && c.SameSite == http.SameSiteStrictMode {
			login = c.Value
		}
	}
	if login == "" || !strings.Contains(w.Body.String(), `"oidc_linked":true`) {
		t.Fatal("missing login or link")
	}
	session, err := s.guard.Session(login)
	if err != nil {
		t.Fatal(err)
	}
	if w = post("DELETE", account, password, login, session.CSRF, nil); w.Code != 200 || !strings.Contains(w.Body.String(), `"signed_out":true`) {
		t.Fatal("unlink", w.Code, w.Body)
	}
	if u, _ := s.guard.Session(login); u.Name != "" {
		t.Fatal("external login survived unlink")
	}
	if u, _ := s.guard.Session(sid); u.Name == "" {
		t.Fatal("unlink lost local session")
	}
	if _, err = db.Exec("DELETE FROM users"); err != nil || option() || post("POST", start, "", "", "", nil).Code != 409 {
		t.Fatal("OIDC allowed before bootstrap", err)
	}
}
