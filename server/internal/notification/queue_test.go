package notification

import (
	"context"
	"encoding/json"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestProviderCatalogCoversOnePush verifies the complete 1.10.0 channel set.
func TestProviderCatalogCoversOnePush(t *testing.T) {
	want := strings.Fields("bark custom gocqhttp dingtalk discord pushplus pushdeer qmsg serverchan serverchanturbo smtp telegram wechatworkapp wechatworkbot lark gotify ntfy wpush")
	got := providerCatalog()
	if len(got) != len(want) {
		t.Fatalf("provider count = %d, want %d", len(got), len(want))
	}
	for i, entry := range got {
		if entry["name"] != want[i] || len(entry["fields"].([]string)) == 0 {
			t.Fatalf("provider entry %d is incomplete: %#v", i, entry)
		}
	}
}

// TestDelivery uses a real one-shot Python process with a loopback recipient.
func TestDelivery(t *testing.T) {
	s, e := storage.Open(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	if _, e = s.InitAdmin("example-admin-password"); e != nil {
		t.Fatal(e)
	}
	if e = s.Provision(); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Exec("UPDATE users SET expires_at=unixepoch()+1000"); e != nil {
		t.Fatal(e)
	}
	messages := make(chan string, 5)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/send_msg" {
			messages <- r.URL.Query().Get("message")
		} else {
			var m map[string]any
			if e := json.NewDecoder(r.Body).Decode(&m); e != nil {
				t.Error(e)
			}
			messages <- m["title"].(string)
		}
		w.Write([]byte(`{"retcode":0}`))
	}))
	defer server.Close()
	q := Queue{DB: s, Root: filepath.Join("..", "..", "..")}
	conf := Config{Enabled: true, URL: server.URL, Events: []string{"account_expiring", "device_offline"}, Provider: "custom"}
	if e = q.Save(conf); e != nil {
		t.Fatal(e)
	}
	if strings.Contains(s.Setting("push_onepush_config", ""), server.URL) {
		t.Fatal("plaintext configuration")
	}
	now := time.Now().Unix()
	t.Setenv("NOTIFICATION_ALLOWED_HOSTS", "")
	if e = q.Tick(context.Background(), now); e != nil {
		t.Fatal(e)
	}
	var attempts int
	if e = s.QueryRow("SELECT attempts FROM push_deliveries WHERE state='pending'").Scan(&attempts); e != nil || attempts != 1 || len(messages) != 0 {
		t.Fatal("target should be denied", e)
	}
	t.Setenv("NOTIFICATION_ALLOWED_HOSTS", "127.0.0.1")
	if e = q.Tick(context.Background(), now+65); e != nil || len(messages) != 1 {
		t.Fatal("retry", e, len(messages))
	}
	if <-messages != "账户即将到期" {
		t.Fatal("template")
	}
	if e = q.Tick(context.Background(), now+130); e != nil || len(messages) != 0 {
		t.Fatal("duplicate")
	}
	if _, e = s.Exec("UPDATE users SET qq='123456'"); e != nil {
		t.Fatal(e)
	}
	conf.Provider = "gocqhttp"
	if e = q.Save(conf); e != nil {
		t.Fatal(e)
	}
	if e = q.Offline("dev", "10.2.3.4:5555", now); e != nil {
		t.Fatal(e)
	}
	if e = q.Tick(context.Background(), now+131); e != nil || len(messages) != 1 {
		t.Fatal("offline", e)
	}
	if text := <-messages; !strings.Contains(text, "Device") || strings.Contains(text, "5555") {
		t.Fatal("private endpoint")
	}
	conf.Events = append(conf.Events, "alas_error")
	if e = q.Save(conf); e != nil {
		t.Fatal(e)
	}
	tx, e := s.Begin()
	if e != nil {
		t.Fatal(e)
	}
	defer tx.Rollback()
	if e = q.QueueALASError(tx, "relay-test", "Phone", "Phone · Demo · ScriptError", now+132); e != nil {
		t.Fatal(e)
	}
	if e = tx.Commit(); e != nil {
		t.Fatal(e)
	}
	if e = q.Tick(context.Background(), now+132); e != nil || len(messages) != 1 {
		t.Fatal("ALAS delivery", e)
	}
	if text := <-messages; !strings.Contains(text, "Phone · Demo · ScriptError") {
		t.Fatal("missing instance or cause", text)
	}
	if e = q.Offline("dev", "Demo", now+1); e != nil {
		t.Fatal(e)
	}
	if _, e = s.Exec("UPDATE users SET enabled=0"); e != nil {
		t.Fatal(e)
	}
	if e = q.Tick(context.Background(), now+132); e != nil || len(messages) != 0 {
		t.Fatal("stale recipient")
	}
}
