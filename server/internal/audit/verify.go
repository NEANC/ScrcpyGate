package audit

import (
	"context"
	"database/sql"
	"encoding/json/v2"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"time"
)

// Barrier waits for preceding writes without stopping the writer for subsequent requests.
func (l *Log) Barrier(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	done := make(chan struct{})
	select {
	case <-ctx.Done():
		return false
	case l.events <- Event{flush: done}:
	}
	select {
	case <-ctx.Done():
		return false
	case <-done:
		return l.failures.Load() == 0
	}
}

// Health exposes counters only, never request content.
func (l *Log) Health() map[string]any {
	running := true
	select {
	case <-l.done:
		running = false
	default:
	}
	failed, depth := l.failures.Load(), len(l.events)
	return map[string]any{"running": running, "queue_size": depth, "dropped_total": failed, "pending_queue": depth, "queue_capacity": cap(l.events), "write_errors": failed, "ok": failed == 0}
}

// eventHash matches the original sorted UTF-8 JSON representation, including non-ASCII separators.
func eventHash(prev string, data map[string]any) (string, error) {
	b, e := json.Marshal(data, json.Deterministic(true))
	if e != nil {
		return "", e
	}
	return storage.Digest(prev + "\n" + string(b)), nil
}

// Verify walks the retained prefix anchor and events in one consistent read transaction.
func Verify(ctx context.Context, s *storage.Store) map[string]any {
	checked := 0
	failure := func(code string) map[string]any {
		return map[string]any{"ok": false, "checked": checked, "error": code}
	}
	tx, e := s.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if e != nil {
		return failure("verification_failed")
	}
	defer tx.Rollback()
	var head, anchor, pruned, count int64
	var expected, prev string
	if tx.QueryRow("SELECT head_event_id,head_event_hash,event_count,anchor_event_id,anchor_event_hash,pruned_count FROM audit_integrity_state WHERE singleton=1").Scan(&head, &expected, &count, &anchor, &prev, &pruned) != nil {
		return failure("state_missing")
	}
	id := anchor
	rows, e := tx.Query(`SELECT id,prev_hash,event_hash,coalesce(event_id,'') event_id,ts,username,actor_role,action,target_type,target_id,outcome,reason,severity,request_id,source_ip,user_agent,detail,metadata_json,schema_version,coalesce(dedupe_key,'') dedupe_key FROM audit_log ORDER BY id`)
	if e != nil {
		return failure("verification_failed")
	}
	defer rows.Close()
	cols, e := rows.Columns()
	if e != nil {
		return failure("verification_failed")
	}
	var link, hash string
	values := make([]any, len(cols)-3)
	dest := []any{&id, &link, &hash}
	for i := range values {
		dest = append(dest, &values[i])
	}
	data := map[string]any{}
	for rows.Next() {
		if rows.Scan(dest...) != nil {
			return failure("verification_failed")
		}
		for i, k := range cols[3:] {
			data[k] = values[i]
		}
		digest, e := eventHash(prev, data)
		if e != nil {
			return failure("verification_failed")
		}
		if link != prev || hash != digest {
			code := "event_hash_mismatch"
			if link != prev {
				code = "chain_link_mismatch"
			}
			out := failure(code)
			out["audit_id"] = id
			return out
		}
		prev = digest
		checked++
	}
	if rows.Err() != nil {
		return failure("verification_failed")
	}
	if prev != expected || int64(checked) != count || id != head {
		return failure("chain_head_mismatch")
	}
	return map[string]any{"ok": true, "checked": checked, "head_event_id": head, "head_event_hash": prev, "anchor_event_id": anchor, "pruned_count": pruned}
}
