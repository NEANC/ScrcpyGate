package api

import (
	"context"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/audit"
	"sync"
	"time"
)

// guardEvent records completed automation without exposing WebUI credentials or config contents.
func (s *Server) guardEvent(user, name, action string) {
	if s.events != nil {
		s.events.Write(audit.Event{User: user, Action: action, Target: name, Status: 200, Method: "SYSTEM"})
	}
}

// MonitorALAS checks persisted instance guards while ALAS is enabled.
func (s *Server) MonitorALAS(ctx context.Context) {
	// A slow WebUI must not delay recovery for unrelated instances.
	var worker sync.WaitGroup
	worker.Go(func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-s.relayWake:
				v, err := s.alasSettingsSnapshot()
				if err == nil && v.enabled && !v.keyFailed {
					s.syncRelays(ctx, v)
				}
			}
		}
	})
	defer worker.Wait()
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			v, err := s.alasSettingsSnapshot()
			if err == nil && v.enabled && !v.keyFailed {
				s.wakeRelay()
				s.checkALASGuards(ctx, v)
			}
		}
	}
}
