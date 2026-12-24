// Package auth implements local login policy, session management and built-in PoW v1.
package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"fmt"
	"math/big"
	"strings"
	"time"
)

// The order of these ASCII-only fields is the canonical order used by the Python signer.
type parameters struct {
	Algorithm string   `json:"algorithm"`
	Max       int      `json:"max_number"`
	Salt      string   `json:"salt"`
	Targets   []string `json:"targets"`
}
type Challenge struct {
	Expires    int64      `json:"expires_at"`
	ID         string     `json:"id"`
	Parameters parameters `json:"parameters"`
	Provider   string     `json:"provider"`
	Purpose    string     `json:"purpose"`
	Version    int        `json:"version"`
	Signature  string     `json:"signature,omitempty"`
}

// signature signs the envelope independently of property order in the submitted JSON.
func (g *Guard) signature(c Challenge) string {
	c.Signature = ""
	b, _ := json.Marshal(c)
	mac := hmac.New(sha256.New, g.key)
	mac.Write([]byte("ScrcpyGate:pow:envelope:v1\x00"))
	mac.Write(b)
	return hex.EncodeToString(mac.Sum(nil))
}

// target hashes a single bounded challenge value using the browser protocol.
func (c Challenge) target(index, n int) string {
	return fmt.Sprintf("%x", sha256.Sum256(fmt.Appendf(nil, "ScrcpyGate:login:pow:v1:%s:%s:%d:%d", c.ID, c.Parameters.Salt, index, n)))
}

// randomID generates one protocol identifier or salt.
func randomID() string { var id [16]byte; rand.Read(id[:]); return hex.EncodeToString(id[:]) }

// Issue limits live challenges per IP and globally in the same immediate write transaction.
func (g *Guard) Issue(ip, name string, failures int) (Challenge, int, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	p := g.policy
	now := time.Now()
	interval := time.Duration(p.Interval) * time.Second
	var c Challenge
	if interval > 0 {
		for k, v := range g.issued {
			if now.Sub(v) >= interval {
				delete(g.issued, k)
			}
		}
		if at, ok := g.issued[ip]; ok {
			return c, int((interval - now.Sub(at) + time.Millisecond - 1) / time.Millisecond), nil
		}
		if len(g.issued) >= 10000 {
			return c, 1000, nil
		}
	}
	bits := min(p.Max, p.Base+max(0, failures-p.After)*p.Step)
	bound := 1 << (bits - 1)
	c = Challenge{Expires: now.Unix() + int64(p.TTL), ID: randomID(), Provider: "builtin", Purpose: "login", Version: 1, Parameters: parameters{"SHA-256", bound - 1, randomID(), make([]string, 4)}}
	for i := range c.Parameters.Targets {
		n, e := rand.Int(rand.Reader, big.NewInt(int64(bound)))
		if e != nil {
			return c, 0, e
		}
		c.Parameters.Targets[i] = c.target(i, int(n.Int64()))
	}
	c.Signature = g.signature(c)
	tx, e := g.db.Begin()
	if e != nil {
		return c, 0, e
	}
	defer tx.Rollback()
	if _, e = tx.Exec("DELETE FROM login_pow_challenges WHERE expires<=?", now.Unix()); e != nil {
		return c, 0, e
	}
	res, e := tx.Exec(`INSERT INTO login_pow_challenges(challenge_id,provider,fingerprint,expires,ip,username)
 SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM login_pow_challenges)<10000 AND (SELECT count(*) FROM login_pow_challenges WHERE ip=?)<64`, c.ID, c.Provider, c.Signature, c.Expires, ip, name, ip)
	if e != nil {
		return c, 0, e
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return Challenge{}, 5000, nil
	}
	if e = tx.Commit(); e == nil && interval > 0 {
		g.issued[ip] = now
	}
	return c, 0, e
}

// Verify rejects ambiguous JSON before signing and consumes only a matching unexpired proof.
func (g *Guard) Verify(proof, ip, user string) string {
	if len(proof) == 0 || len(proof) > 8192 || strings.ContainsAny(proof, "\r\n") {
		return "proof_invalid"
	}
	b, e := base64.StdEncoding.Strict().DecodeString(proof)
	var data struct {
		Challenge Challenge `json:"challenge"`
		Solution  []*int    `json:"solution"`
	}
	if e != nil || jsonv2.Unmarshal(b, &data, jsonv2.RejectUnknownMembers(true)) != nil {
		return "proof_invalid"
	}
	c := data.Challenge
	p := c.Parameters
	if c.Provider != "builtin" || c.Purpose != "login" || c.Version != 1 || c.Expires <= 0 || c.Expires >= 1<<53 || len(c.ID) != 32 || len(c.Signature) != 64 || len(p.Salt) != 32 || p.Algorithm != "SHA-256" || p.Max < 0 || p.Max > 134217727 || len(p.Targets) != 4 {
		return "proof_invalid"
	}
	if !hmac.Equal([]byte(g.signature(c)), []byte(c.Signature)) {
		return "signature_mismatch"
	}
	var used bool
	var source, username, fingerprint, provider string
	var expires float64
	e = g.db.QueryRow("SELECT used,ip,username,fingerprint,provider,expires FROM login_pow_challenges WHERE challenge_id=?", c.ID).Scan(&used, &source, &username, &fingerprint, &provider, &expires)
	if e == sql.ErrNoRows {
		return "challenge_unknown"
	}
	if e != nil {
		return "provider_unavailable"
	}
	if used {
		return "challenge_reused"
	}
	if source != ip || username != user {
		return "challenge_binding_mismatch"
	}
	now := time.Now().Unix()
	if now >= c.Expires || float64(now) >= expires {
		return "challenge_expired"
	}
	if fingerprint != c.Signature || provider != "builtin" {
		return "signature_mismatch"
	}
	if len(data.Solution) != 4 {
		return "insufficient_work"
	}
	for i, n := range data.Solution {
		if n == nil || *n < 0 || *n > p.Max || !hmac.Equal([]byte(c.target(i, *n)), []byte(p.Targets[i])) {
			return "insufficient_work"
		}
	}
	result, e := g.db.Exec("UPDATE login_pow_challenges SET used=1 WHERE challenge_id=? AND provider='builtin' AND fingerprint=? AND ip=? AND username=? AND used=0 AND expires>unixepoch()", c.ID, c.Signature, ip, user)
	if e != nil {
		return "provider_unavailable"
	}
	if n, _ := result.RowsAffected(); n != 1 {
		return "challenge_reused_or_expired"
	}
	return "ok"
}
