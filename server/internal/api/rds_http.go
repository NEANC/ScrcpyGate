package api

import (
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/rdctun"
)

type rdsRequestKey struct{}

func isRDS(r *http.Request) bool {
	return r.Context().Value(rdsRequestKey{}) != nil
}

// The mesh forwards TCP directly. Never trust proxy headers or use configured
// cross-origin exceptions on this listener, even behind a trusted local proxy.
func (s *Server) serveRDS(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !dataRoute(r) {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	remote, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || !remote.Addr().IsLoopback() || hasForwardingHeaders(r) {
		fail(w, 403, "invalid RDS source")
		return
	}
	host, err := netip.ParseAddrPort(r.Host)
	if err != nil || !host.Addr().Is4() || !host.Addr().IsLoopback() || host.Port() == 0 {
		fail(w, 400, "invalid host")
		return
	}
	if origins := r.Header.Values("Origin"); len(origins) > 0 && (len(origins) != 1 || !strings.EqualFold(origins[0], "http://"+r.Host)) {
		fail(w, 403, "invalid origin")
		return
	}
	s.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), rdsRequestKey{}, true)))
}

func (s *Server) rdsHTTP(ctx context.Context, listener net.Listener, cancel context.CancelFunc) *http.Server {
	handler := s.serveRDS
	if listener.Addr().Network() == "unix" || rdctun.Scoped(listener) {
		// A private adapter or a TUN-bound listener has already checked the peer.
		handler = func(w http.ResponseWriter, r *http.Request) {
			r.RemoteAddr = "127.0.0.1:15788"
			s.serveRDS(w, r)
		}
	}
	srv := &http.Server{
		Handler:           http.HandlerFunc(handler),
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		ErrorLog:          log.New(io.Discard, "", 0),
	}
	go func() {
		if err := srv.Serve(listener); err != http.ErrServerClosed {
			cancel()
		}
	}()
	return srv
}

func hasForwardingHeaders(r *http.Request) bool {
	for key := range r.Header {
		key = strings.ToLower(key)
		if key == "forwarded" || strings.HasPrefix(key, "x-forwarded-") || key == "x-real-ip" || key == "via" || key == "cf-connecting-ip" || key == "true-client-ip" {
			return true
		}
	}
	return false
}
