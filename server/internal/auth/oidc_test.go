package auth

import (
	"testing"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
)

// TestOIDCSessions checks an existing installation, identity isolation and revocation.
func TestOIDCSessions(t *testing.T) {
	dir := t.TempDir()
	db, err := storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.InitAdmin("local-test-password"); err != nil {
		t.Fatal(err)
	}
	// Simulate the existing v4 database before OIDC is enabled.
	if _, err = db.Exec("DROP TABLE oidc_sessions; DROP TABLE oidc_links"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	db, err = storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	g, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	c := &config.Config{}
	local, _, err := g.Login(c, "admin", "local-test-password", "ip", "", "", "", false)
	if err != nil || local == "" {
		t.Fatal("local login", err)
	}
	id := Identity{Issuer: "https://id.example", Subject: "person-1", ClientID: "gate"}
	if _, err = db.Exec("INSERT INTO oidc_links(username,issuer,subject) VALUES('admin',?,?)", id.Issuer, id.Subject); err != nil {
		t.Fatal(err)
	}
	for _, wrong := range []Identity{{Issuer: "https://other.example", Subject: id.Subject}, {Issuer: id.Issuer, Subject: "admin"}} {
		if sid, err := g.LoginOIDC(c, wrong, "ip", "", ""); err != nil || sid != "" {
			t.Fatal("accepted a different issuer or subject", err)
		}
	}
	for _, state := range []string{"enabled=0", "enabled=1,must_change_password=1", "must_change_password=0,expires_at=1"} {
		if _, err = db.Exec("UPDATE users SET " + state); err != nil {
			t.Fatal(err)
		}
		if sid, err := g.LoginOIDC(c, id, "ip", "", ""); err != nil || sid != "" {
			t.Fatal("accepted restricted user", state, err)
		}
	}
	if _, err = db.Exec("UPDATE users SET expires_at=NULL"); err != nil {
		t.Fatal(err)
	}
	sid, err := g.LoginOIDC(c, id, "ip", "browser", "test")
	if err != nil || sid == "" {
		t.Fatal("missing oidc session", err)
	}
	if u, err := g.Session(sid); err != nil || u.Name != "admin" || u.Role != "admin" || u.CSRF == "" {
		t.Fatal("local grants or CSRF missing", err)
	}
	if err = g.RevokeStaleOIDC(id.Issuer, id.ClientID); err != nil {
		t.Fatal(err)
	}
	if u, _ := g.Session(sid); u.Name == "" {
		t.Fatal("restart discarded valid login")
	}
	if err = g.RevokeStaleOIDC("", ""); err != nil {
		t.Fatal(err)
	}
	if u, err := g.Session(sid); err != nil || u.Name != "" {
		t.Fatal("disabled OIDC retained login", err)
	}
	if u, err := g.Session(local); err != nil || u.Name != "admin" {
		t.Fatal("disabled OIDC affected local login", err)
	}
}
