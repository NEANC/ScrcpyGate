// Command scrcpygate runs the isolated Go service and local administration commands.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/api"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/notification"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// main reports only operational errors and exits after outstanding writes are flushed.
func main() {
	if e := run(os.Args[1:]); e != nil {
		slog.Error("scrcpygate", "error", e)
		os.Exit(1)
	}
}

// run validates CLI intent before provisioning any state.
func run(args []string) error {
	// Compose run passes the legacy command after the Go image entrypoint.
	if len(args) >= 3 && args[0] == "python" && args[1] == "-m" && args[2] == "app.cli" {
		args = args[3:]
		if len(args) == 0 {
			args = []string{"initial-password"}
		}
		if args[0] == "serve" {
			return errors.New("unknown legacy command")
		}
	}
	cmd := "serve"
	if len(args) > 0 {
		cmd, args = args[0], args[1:]
	}
	if len(args) != 0 && cmd != "ban" && cmd != "unban" && !(cmd == "alas-token-status" && len(args) == 1 && args[0] == "--check") {
		return errors.New("unexpected arguments")
	}
	switch cmd {
	case "bootstrap-admin", "initial-password", "reset-admin":
		if !strings.EqualFold(os.Getenv("SCRCPYGATE_SHOW_GENERATED_PASSWORD"), "true") {
			return errors.New("generated password output requires explicit authorization")
		}
	case "healthcheck", "serve", "ban", "ban-list", "unban", "geo-status", "geo-off", "generate-alas-key", "alas-token-status", "migrate-alas-token", "clear-alas-token":
	default:
		return errors.New("unknown command")
	}
	c, e := config.Load()
	if e != nil {
		return e
	}
	if cmd == "healthcheck" {
		return healthcheck(c)
	}
	if cmd == "serve" && os.Getenv("ADB_SERVER_SOCKET") == "" {
		os.Unsetenv("ADB_SERVER_SOCKET")
	}
	dir := c.String("WEB_SCRCPY_DATA_DIR", "data")
	if cmd == "alas-token-status" {
		return storage.TokenStatus(dir)
	}
	s, e := storage.Open(dir)
	if e != nil {
		return e
	}
	defer s.Close()
	switch cmd {
	case "serve", "bootstrap-admin", "initial-password":
		pass, e := config.Secret("INITIAL_ADMIN_PASSWORD")
		if e != nil {
			return e
		}
		created, e := s.InitAdmin(pass, c.Bool("SCRCPYGATE_ADMIN_PASSWORD_FILE", true))
		if e != nil {
			return e
		}
		if cmd != "serve" {
			if created == "" && cmd == "initial-password" {
				return errors.New("no new initial password")
			}
			fmt.Println(created)
			return nil
		}
		if e = c.Apply([]byte(s.Setting("runtime_options_v1", "{}"))); e != nil {
			return e
		}
		if v := os.Getenv("LOGIN_POW_PROVIDER"); v != "" && v != "builtin" {
			slog.Warn("LOGIN_POW_PROVIDER 已停用，登录验证统一使用内置 PoW")
		}
		if e = s.Provision(); e != nil {
			slog.Warn("ALAS and notification key unavailable", "error", e)
		}
		return serve(s, c)
	case "reset-admin":
		password := storage.Token(24)
		tx, e := s.Begin()
		if e != nil {
			return e
		}
		defer tx.Rollback()
		res, e := tx.Exec("UPDATE users SET password_hash=?,must_change_password=1 WHERE username='admin' AND role='admin'", storage.HashPassword(password))
		if e != nil {
			return e
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return errors.New("administrator not found")
		}
		if _, e = tx.Exec("DELETE FROM sessions WHERE username='admin'"); e != nil {
			return e
		}
		if e = tx.Commit(); e != nil {
			return e
		}
		os.Remove(filepath.Join(dir, "initial_admin_password.txt"))
		fmt.Println(password)
		return nil
	case "ban", "unban":
		if len(args) < 1 || cmd == "unban" && len(args) != 1 {
			return errors.New("expected IP address")
		}
		f := flag.NewFlagSet(cmd, flag.ContinueOnError)
		preset := f.String("preset", "", "duration")
		reason := f.String("reason", "", "reason")
		seconds := f.Int("seconds", 0, "seconds")
		if e = f.Parse(args[1:]); e != nil {
			return e
		}
		if f.NArg() != 0 {
			return errors.New("unexpected arguments")
		}
		if e = s.Ban(args[0], "cli", *reason, *preset, *seconds, cmd == "unban"); e != nil {
			return e
		}
	case "ban-list":
		rows, e := s.ListBans()
		if e != nil {
			return e
		}
		return json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true, "bans": rows})
	case "geo-off":
		e = s.Save(map[string]string{"geo_mode": "off"})
	case "geo-status":
		return json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true, "mode": s.Setting("geo_mode", c.String("GEO_MODE", "off"))})
	case "generate-alas-key":
		e = s.Provision()
	case "clear-alas-token":
		e = s.Save(map[string]string{"alas_token": "", "alas_enabled": "false"})
	case "migrate-alas-token":
		v := s.Setting("alas_token", "")
		if v != "" {
			if strings.HasPrefix(v, "v1:") {
				v, e = s.Unseal("v1:", v)
				if e != nil {
					return e
				}
			}
			if v, e = s.Seal("v1:", v); e != nil {
				return e
			}
			e = s.Save(map[string]string{"alas_token": v})
		}
	}
	if e != nil {
		return e
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]bool{"ok": true})
}

// listenAddress resolves both bridge and host networking for the server and its health check.
func listenAddress(c *config.Config) (string, error) {
	host := c.String("WEB_SCRCPY_INTERNAL_BIND", c.String("WEB_SCRCPY_BIND", "127.0.0.1"))
	port, err := strconv.Atoi(c.String("WEB_SCRCPY_INTERNAL_PORT", c.String("WEB_SCRCPY_PORT", "5000")))
	if err != nil || port < 1 || port > 65535 || strings.ContainsAny(host, "/@?#") {
		return "", errors.New("invalid server address")
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), nil
}

// healthcheck queries only the configured HTTP listener without proxying or opening a database.
func healthcheck(c *config.Config) error {
	addr, err := listenAddress(c)
	if err != nil {
		return err
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	switch host {
	case "0.0.0.0":
		host = "127.0.0.1"
	case "::":
		host = "::1"
	}
	u := url.URL{Scheme: "http", Host: net.JoinHostPort(host, port), Path: "/healthz"}
	client := http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(u.String())
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var status struct{ OK bool }
	if resp.StatusCode != 200 || json.NewDecoder(resp.Body).Decode(&status) != nil || !status.OK {
		return errors.New("unhealthy service")
	}
	return nil
}

// serve waits for termination, shuts down HTTP and drains the database writer.
func serve(s *storage.Store, c *config.Config) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	events := audit.Start(s)
	defer events.Close()
	mux, err := api.New(s, c, events, c.String("SCRCPYGATE_ROOT", "."))
	if err != nil {
		return err
	}
	defer mux.Close()
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewMultiHandler(slog.NewTextHandler(os.Stderr, nil), mux.RuntimeHandler())))
	defer slog.SetDefault(previous)
	slog.Info("ScrcpyGate service initialized")
	addr, err := listenAddress(c)
	if err != nil {
		return err
	}
	srv := &http.Server{BaseContext: func(net.Listener) context.Context { return ctx }, Addr: addr, Handler: mux, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second}
	var workers sync.WaitGroup
	defer workers.Wait()
	defer stop()
	workers.Go(func() { mux.MonitorGeo(ctx) })
	workers.Go(func() { mux.MonitorALAS(ctx) })
	workers.Go(func() { mux.MonitorDevices(ctx) })
	workers.Go(func() { mux.MonitorMirrors(ctx) })
	q := notification.Queue{DB: s, Root: c.String("SCRCPYGATE_ROOT", ".")}
	workers.Go(func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				if e := q.Tick(ctx, now.Unix()); e != nil && ctx.Err() == nil {
					slog.Error("notification queue unavailable")
				}
			}
		}
	})
	result := make(chan error, 1)
	go func() { result <- srv.ListenAndServe() }()
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for {
		select {
		case e := <-result:
			return e
		case <-ticker.C:
			s.PruneInitialPassword(time.Now())
			mux.PruneLogs(time.Now())
			if e := audit.Maintain(s, time.Now()); e != nil {
				slog.Error("maintenance", "error", e)
			}
		case <-ctx.Done():
			timeout, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			if e := srv.Shutdown(timeout); e != nil {
				srv.Close()
				return e
			}
			return nil
		}
	}
}
