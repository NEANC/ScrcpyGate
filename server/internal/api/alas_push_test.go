package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// TestAlasTemplate checks that secrets stay at the remote and manual edits survive cleanup.
func TestAlasTemplate(t *testing.T) {
	s, db := fixture(t)
	if e := db.Provision(); e != nil {
		t.Fatal(e)
	}
	sid, csrf := adminSession(t, s)
	addViewer(t, s)
	var lock sync.Mutex
	saved := "provider: null"
	writes := 0
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		if r.Header.Get("X-Alas-Gyre-Token") != "demo-value" {
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/api/gyre/status" {
			fmt.Fprint(w, `{"status":"idle"}`)
			return
		}
		if r.Method == "PUT" {
			var p struct {
				Data struct {
					Identifier int64
					Alas       struct {
						Error struct{ OnePushConfig string }
					}
				}
			}
			if e := json.NewDecoder(r.Body).Decode(&p); e != nil {
				t.Error(e)
			}
			if p.Data.Identifier != 9007199254740993 {
				t.Error("changed unrelated numeric ID")
			}
			writes++
			saved = p.Data.Alas.Error.OnePushConfig
			fmt.Fprint(w, `{"ok":true}`)
			return
		}
		raw := saved
		if r.URL.Query().Get("config") == "source" {
			raw = "provider: gocqhttp\nsecret: do-not-store\nparams:\n  user_id: 10"
		}
		json.NewEncoder(w).Encode(M{"data": M{"Identifier": int64(9007199254740993), "Alas": M{"Error": M{"OnePushConfig": raw}}}})
	}))
	defer up.Close()
	token, e := db.Seal("v1:", "demo-value")
	if e != nil {
		t.Fatal(e)
	}
	if e = db.Save(map[string]string{"alas_enabled": "true", "alas_base_url": up.URL, "alas_token": token}); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Exec("UPDATE users SET qq='123456' WHERE username='viewer'"); e != nil {
		t.Fatal(e)
	}
	const path = "/api/admin/push/alas-template"
	const binding = "/api/admin/alas/permissions"
	put := func(path, data string, code int) string {
		t.Helper()
		w := call(s, "PUT", path, data, sid, csrf)
		if w.Code != code || strings.Contains(w.Body.String(), "do-not-store") {
			t.Fatal(w.Code, w.Body)
		}
		return w.Body.String()
	}
	put(path, `{"config_name":"source","recipient_field":"params.none"}`, 400)
	put(path, `{"config_name":"source","recipient_field":"params.user_id"}`, 200)
	if strings.Contains(db.Setting("alas_push_template", ""), "do-not-store") {
		t.Fatal("template secret persisted")
	}
	const bind = `{"username":"viewer","config_name":"demo","can_run":true}`
	const remove = `{"username":"viewer","config_name":"demo","enabled":false}`
	if !strings.Contains(put(binding, bind, 200), "applied") {
		t.Fatal("not applied")
	}
	lock.Lock()
	ok := strings.Contains(saved, "user_id: 123456") && writes == 1
	lock.Unlock()
	if !ok {
		t.Fatal("numeric recipient")
	}
	put(binding, remove, 200)
	lock.Lock()
	ok = saved == "provider: null" && writes == 2
	lock.Unlock()
	if !ok {
		t.Fatal("managed cleanup")
	}
	put(binding, bind, 200)
	lock.Lock()
	saved = "provider: custom\nname: user"
	lock.Unlock()
	if !strings.Contains(put(binding, remove, 200), "manual_config_preserved") {
		t.Fatal("manual config lost")
	}
	lock.Lock()
	defer lock.Unlock()
	if writes != 3 {
		t.Fatal("unexpected write")
	}
}
