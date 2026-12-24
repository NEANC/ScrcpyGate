package storage

import (
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"time"
)

// Ban changes the current decision and records its history in one transaction.
func (s *Store) Ban(address, actor, reason, preset string, seconds int, revoke bool) error {
	ip, e := netip.ParseAddr(address)
	if e != nil || ip.Zone() != "" {
		return errors.New("invalid ip")
	}
	ip = ip.Unmap()
	if !revoke {
		if ip.IsUnspecified() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsMulticast() {
			return errors.New("protected ip")
		}
		locals, e := net.InterfaceAddrs()
		if e != nil {
			return e
		}
		for _, local := range locals {
			if p, e := netip.ParsePrefix(local.String()); e == nil && p.Addr().Unmap() == ip {
				return errors.New("local ip")
			}
		}
	}
	now := time.Now().Unix()
	addr := ip.String()
	tx, e := s.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	action := "ban"
	var expires any
	if revoke {
		action = "unban"
		res, e := tx.Exec("UPDATE ip_bans SET revoked_ts=?,revoked_by=?,updated_ts=? WHERE ip=? AND revoked_ts IS NULL", now, actor, now, addr)
		if e != nil {
			return e
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errors.New("not banned")
		}
	} else {
		if preset != "" {
			seconds = map[string]int{"15m": 900, "1h": 3600, "24h": 86400, "7d": 604800}[preset]
		}
		if preset != "permanent" {
			if seconds <= 0 || seconds > 31536000 {
				return errors.New("invalid duration")
			}
			expires = now + int64(seconds)
		}
		if _, e = tx.Exec("INSERT OR REPLACE INTO ip_bans(ip,created_ts,updated_ts,expires_ts,permanent,reason,actor) VALUES(?,?,?,?,?,?,?)", addr, now, now, expires, preset == "permanent", reason, actor); e != nil {
			return e
		}
	}
	detail, _ := json.Marshal(map[string]any{"reason": reason, "expires_ts": expires})
	if _, e = tx.Exec("INSERT INTO ip_ban_events(ts,ip,action,actor,detail_json) VALUES(?,?,?,?,?)", now, addr, action, actor, string(detail)); e != nil {
		return e
	}
	return tx.Commit()
}

// Banned reads live state so an administrator's unban command is immediately effective.
func (s *Store) Banned(ip string) (bool, error) {
	var banned bool
	e := s.QueryRow("SELECT EXISTS(SELECT 1 FROM ip_bans WHERE ip=? AND revoked_ts IS NULL AND (permanent=1 OR expires_ts>unixepoch()))", ip).Scan(&banned)
	return banned, e
}
