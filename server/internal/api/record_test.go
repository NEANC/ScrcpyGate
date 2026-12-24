package api

import (
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"strings"
	"testing"
	"time"
)

// TestRecordMailbox verifies consent, reconnect, selective persistence and receipt-bound delivery.
func TestRecordMailbox(t *testing.T) {
	s, db := fixture(t)
	admin, key := adminSession(t, s)
	sid, csrf := addViewer(t, s)
	w := call(s, "PUT", "/api/admin/devices", `{"address":"test-rec"}`, admin, key)
	var res M
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &res) != nil {
		t.Fatal(w.Body)
	}
	id := res["device_id"].(string)
	pub := db.PublicID(id)
	w = call(s, "PUT", "/api/admin/permissions", `{"device_id":"`+pub+`","username":"viewer","can_view":true}`, admin, key)
	if w.Code != 200 {
		t.Fatal(w.Body)
	}
	endpoint := func(client, user, cookie, device string) *page {
		p := &page{user: user, hash: storage.Digest(cookie), device: device, revoked: make(chan struct{}), notices: make(chan M, 16)}
		s.records.join(p, client, "browser", "::1", "Mozilla")
		return p
	}
	endpoint("a", "admin", admin, id)
	idle := endpoint("events", "viewer", sid, "")
	route := func(action string, body M, asAdmin bool, status int) M {
		t.Helper()
		method := "POST"
		if body == nil {
			method = "GET"
		}
		b, _ := json.Marshal(body)
		cookie, k := sid, csrf
		if asAdmin {
			cookie, k = admin, key
		}
		w := call(s, method, "/api/devices/"+pub+"/mirror/record/"+action, string(b), cookie, k)
		var result M
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatal(action, w.Code, w.Body)
		}
		return result
	}
	route("online", nil, false, 403)
	if len(route("online", nil, true, 200)["terminals"].([]any)) != 1 {
		t.Fatal("idle")
	}
	start := route("start", M{"client_id": "a", "selective": true}, true, 200)
	session := start["session"].(M)["session"]
	route("invite", M{"client_id": "a", "session": session, "terminals": []string{"events"}}, true, 200)
	if len(idle.notices) == 0 || (<-idle.notices)["type"] != "record_request" {
		t.Fatal("invite")
	}
	p := endpoint("b", "viewer", sid, id)
	if route("attach", M{"client_id": "b"}, false, 200)["role"] != "invited" || len(p.notices) == 0 {
		t.Fatal("attach")
	}
	cp := M{"session": session, "client_id": "b", "entries": []M{{"kind": "video", "seq": 1, "t": 12, "data": M{"sdp": "secret", "gatewayGapMs": 31}}}, "stream": "test"}
	route("checkpoint", cp, false, 403)
	token := route("respond", M{"session": session, "client_id": "b", "accept": true}, false, 200)["resume_token"]
	route("checkpoint", cp, false, 200)
	route("history", nil, false, 403)
	endpoint("b2", "viewer", sid, id)
	resume := M{"session": session, "client_id": "b2", "role": "participant", "resume_token": token}
	if route("attach", resume, false, 200)["role"] != "resume_pending" {
		t.Fatal("premature takeover")
	}
	s.records.leave("b")
	if route("attach", resume, false, 200)["role"] != "participant" {
		t.Fatal("reconnect")
	}
	upload := M{"session": session, "client_id": "b2", "timeline": M{"entries": []string{"private"}}}
	route("upload", upload, false, 409)
	route("stop", M{"session": session}, true, 200)
	up := route("upload", upload, false, 200)
	req := M{"session": session, "client_id": "a", "resume_token": "wrong"}
	route("receive", req, true, 403)
	req["resume_token"] = start["resume_token"]
	req["ack"] = up["upload_id"]
	route("receive", req, true, 409)
	delete(req, "ack")
	bundle := route("receive", req, true, 200)["bundle"].(M)
	if bundle["upload_id"] != up["upload_id"] || bundle["timeline"].(M)["entries"].([]any)[0] != "private" {
		t.Fatal(bundle)
	}
	req["ack"] = up["upload_id"]
	if route("receive", req, true, 200)["in_progress"] != false {
		t.Fatal("failed ack")
	}
	if route("upload", upload, false, 200)["delivered"] != true {
		t.Fatal("lost receipt")
	}
	export := route("history/export?session="+session.(string), nil, true, 200)
	raw, _ := json.Marshal(export)
	if strings.Contains(string(raw), "secret") || strings.Contains(string(raw), "private") || !strings.Contains(string(raw), "gatewayGapMs") {
		t.Fatal("unexpected export")
	}
	route("delete", M{"session": session}, true, 200)
	s.records.purge(time.Now().Add(2 * time.Hour))
	route("receive", req, true, 404)
}
