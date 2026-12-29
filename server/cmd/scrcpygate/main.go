// Command scrcpygate runs the isolated Go service and local administration commands.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/api"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/auth"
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

// resetAdmin also recovers imported users without an administrator, only from the host CLI.
func resetAdmin(s *storage.Store, password string) error {
	hash := storage.HashPassword(password)
	tx, err := s.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.Exec(`INSERT INTO users(username,password_hash,role,created_at)
        SELECT 'admin',?,'admin',datetime('now') WHERE EXISTS(SELECT 1 FROM users)
        AND (NOT EXISTS(SELECT 1 FROM users WHERE role='admin')
             OR EXISTS(SELECT 1 FROM users WHERE username='admin' AND role='admin'))
        ON CONFLICT(username) DO UPDATE SET password_hash=excluded.password_hash,
            role='admin',must_change_password=0,password_reminder_pending=0`, hash)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return errors.New("administrator not found")
	}
	if _, err = tx.Exec("DELETE FROM sessions WHERE username='admin'"); err != nil {
		return err
	}
	if _, err = tx.Exec("DELETE FROM oidc_links WHERE username='admin'"); err != nil {
		return err
	}
	return tx.Commit()
}

// run validates CLI intent before provisioning any state.
func run(args []string) error {
	cmd := "serve"
	if len(args) > 0 {
		cmd, args = args[0], args[1:]
	}
	if len(args) != 0 && cmd != "ban" && cmd != "unban" && !(cmd == "credential-status" && len(args) == 1 && args[0] == "--check") {
		return errors.New("unexpected arguments")
	}
	switch cmd {
	case "reset-admin", "healthcheck", "serve", "ban", "ban-list", "unban", "generate-alas-key", "credential-status", "rotate-credentials", "clear-alas-password":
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
	if cmd == "credential-status" {
		return storage.CredentialStatus(dir)
	}
	s, e := storage.Open(dir)
	if e != nil {
		return e
	}
	defer s.Close()
	switch cmd {
	case "serve":
		if e = s.Provision(); e != nil {
			slog.Warn("ALAS and notification key unavailable", "error", e)
		}
		if empty, err := s.SetupRequired(); err != nil {
			return err
		} else if empty {
			pass, err := config.Secret("INITIAL_ADMIN_PASSWORD")
			if err != nil {
				return err
			}
			if pass != "" {
				if !auth.ValidPassword("admin", pass, c.Int("MIN_PASSWORD_LENGTH", 12)) {
					return errors.New("invalid administrator password")
				}
				if _, err = s.InitAdmin(pass); err != nil {
					return err
				}
			}
		}
		// Earlier releases left a short-lived plaintext recovery file in the data volume.
		if err := os.Remove(filepath.Join(dir, "initial_admin_password.txt")); err != nil && !os.IsNotExist(err) {
			slog.Warn("could not remove legacy password file", "error", err)
		}
		if e = c.Apply([]byte(s.Setting("runtime_options_v1", "{}"))); e != nil {
			return e
		}
		if v := os.Getenv("LOGIN_POW_PROVIDER"); v != "" && v != "builtin" {
			slog.Warn("LOGIN_POW_PROVIDER 已停用，登录验证统一使用内置 PoW")
		}
		return serve(s, c)
	case "reset-admin":
		input := bufio.NewScanner(os.Stdin)
		if !input.Scan() || !auth.ValidPassword("admin", input.Text(), c.Int("MIN_PASSWORD_LENGTH", 12)) {
			return errors.New("supply a valid administrator password on stdin")
		}
		return resetAdmin(s, input.Text())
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
	case "generate-alas-key":
		e = s.Provision()
	case "clear-alas-password":
		e = s.Save(map[string]string{"alas_password": "", "alas_enabled": "false"})
	case "rotate-credentials":
		if err := s.RotateCredentials(); err != nil {
			return err
		}
		return storage.CredentialStatus(dir)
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
