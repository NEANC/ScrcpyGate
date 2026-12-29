package auth

import (
	"database/sql"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
)

// Identity contains only the verified provider and subject, never a role or a username.
type Identity struct {
	Issuer, Subject, ClientID string
}

// LoginOIDC resolves the binding and checks local access inside the session transaction.
func (g *Guard) LoginOIDC(c *config.Config, id Identity, ip, agent, device string) (string, error) {
	tx, err := g.db.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var name, role string
	err = tx.QueryRow(`UPDATE users SET last_login_at=unixepoch(),last_login_ip=?
		WHERE username=(SELECT username FROM oidc_links WHERE issuer=? AND subject=?)
		AND enabled=1 AND must_change_password=0 AND (expires_at IS NULL OR expires_at>unixepoch())
		RETURNING username,role`, ip, id.Issuer, id.Subject).Scan(&name, &role)
	if err == sql.ErrNoRows {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	sid, _, err := issueSession(tx, c, name, role, ip, agent, device, "", false)
	if err != nil {
		return "", err
	}
	if _, err = tx.Exec("INSERT INTO oidc_sessions(sid,issuer,client_id) VALUES(?,?,?)", storage.Digest(sid), id.Issuer, id.ClientID); err != nil {
		return "", err
	}
	return sid, tx.Commit()
}

// RevokeStaleOIDC keeps local sessions and account bindings when a provider is removed or replaced.
func (g *Guard) RevokeStaleOIDC(issuer, clientID string) error {
	_, err := g.db.Exec("DELETE FROM sessions WHERE sid IN (SELECT sid FROM oidc_sessions WHERE issuer<>? OR client_id<>?)", issuer, clientID)
	return err
}
