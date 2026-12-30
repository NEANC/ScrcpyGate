package device

import (
	"context"
	"database/sql"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/config"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/framebus"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
	"maps"
	"math"
	"net"
	"strings"
	"sync"
	"time"
)

type Device struct {
	ID, Name, Address string
	Enabled           bool
}
type Status struct {
	State        string   `json:"state"`
	OK           bool     `json:"ok"`
	Checked      *int64   `json:"last_checked_at"`
	Seen         *int64   `json:"last_seen_at"`
	Latency      *float64 `json:"latency_ms"`
	Codec        *Codec   `json:"codec,omitempty"`
	address      string
	fingerprint  string
	codecAt      int64
	probeEnabled bool
}
type Manager struct {
	DB       *storage.Store
	ADB      ADB
	cfg      *config.Config
	root     string
	mu       sync.Mutex
	status   map[string]Status
	busy     map[string]chan struct{}
	lists    map[string]*encoderList
	OnChange func(Device, Status, Status)
}

// New assembles a passive registry. Only Monitor starts periodic device access.
func New(db *storage.Store, c *config.Config, root string) *Manager {
	return &Manager{DB: db, cfg: c, root: root, ADB: newADB(c, root), status: map[string]Status{}, busy: map[string]chan struct{}{}, lists: map[string]*encoderList{}}
}

// Get resolves an opaque device reference and reads its current ADB target.
func (m *Manager) Get(ref string) (Device, error) {
	var d Device
	id, e := m.DB.ResolveDevice(ref)
	if e != nil {
		return d, e
	}
	e = m.DB.QueryRow("SELECT id,name,coalesce(nullif(address,''),id),enabled FROM devices WHERE id=?", id).Scan(&d.ID, &d.Name, &d.Address, &d.Enabled)
	return d, e
}

// Encoder resolves the same device overrides for discovery and capture.
func (m *Manager) Encoder(id string) *config.Config {
	return m.cfg.Encoder(m.DB.Setting("runtime_options_v1:"+id, "{}"))
}

// Status is an immutable copy of the latest completed probe.
func (m *Manager) Status(id string) Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	if v, ok := m.status[id]; ok {
		return v
	}
	return Status{State: "unknown"}
}

// Snapshot provides the administrator diagnostics without racing the monitor.
func (m *Manager) Snapshot() map[string]Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return maps.Clone(m.status)
}

// Forget discards a removed or reconfigured device's cached state.
func (m *Manager) Forget(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.status, id)
	delete(m.lists, id)
}

// probe only attempts network auto-connect for TCP targets, never USB serials.
func (m *Manager) probe(ctx context.Context, d Device, connect bool) Status {
	out := Status{State: "offline", address: d.Address}
	if !d.Enabled {
		out.State = "disabled"
		return out
	}
	if !Valid(d.Address, "") {
		return out
	}
	timeout := time.Duration(max(2, m.cfg.Int("ADB_CONNECT_TIMEOUT", 8))) * time.Second
	_, _, split := net.SplitHostPort(d.Address)
	if split == nil {
		start := time.Now()
		conn, e := (&net.Dialer{Timeout: min(timeout, 3*time.Second)}).DialContext(ctx, "tcp", d.Address)
		if e != nil {
			out.State = "network_unreachable"
			return out
		}
		conn.Close()
		latency := math.Round(float64(time.Since(start).Microseconds())/100) / 10
		out.Latency = &latency
	}
	state, _ := m.ADB.Command(ctx, d.Address, timeout, "get-state")
	if state != "device" && split == nil && (connect || m.cfg.Bool("ADB_AUTOCONNECT", true)) {
		m.ADB.Command(ctx, "", timeout, "connect", d.Address)
		state, _ = m.ADB.Command(ctx, d.Address, timeout, "get-state")
	}
	if state != "device" && state != "offline" && state != "unauthorized" {
		raw, _ := m.ADB.Command(ctx, "", timeout, "devices")
		for _, line := range strings.Split(raw, "\n") {
			f := strings.Fields(line)
			if len(f) >= 2 && f[0] == d.Address {
				state = f[1]
				break
			}
		}
	}
	switch state {
	case "device":
		out.State = "online"
		out.OK = true
	case "unauthorized":
		out.State = state
	}
	return out
}

// Check leaves passive heartbeats read-only when automatic connections are off.
func (m *Manager) Check(ctx context.Context, id string, force bool) Status {
	st := m.check(ctx, id, force, false, false)
	m.listEncoders(ctx, id, st, force)
	return st
}

// CheckConnect actively connects a selected network device regardless of heartbeat settings.
func (m *Manager) CheckConnect(ctx context.Context, id string) Status {
	st := m.check(ctx, id, true, false, true)
	m.listEncoders(ctx, id, st, true)
	return st
}

// CheckCapture permits encoder discovery for an explicitly requested stream.
func (m *Manager) CheckCapture(ctx context.Context, id string) Status {
	return m.check(ctx, id, false, true, false)
}

// check serializes probes and discards results if the target changed during I/O.
func (m *Manager) check(ctx context.Context, id string, force, capture, connect bool) Status {
	m.mu.Lock()
	for m.busy[id] != nil {
		done := m.busy[id]
		m.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
			return m.Status(id)
		}
		if !capture {
			return m.Status(id)
		}
		m.mu.Lock()
	}
	done := make(chan struct{})
	m.busy[id] = done
	m.mu.Unlock()
	defer func() { m.mu.Lock(); delete(m.busy, id); close(done); m.mu.Unlock() }()
	d, e := m.Get(id)
	if e != nil {
		if e == sql.ErrNoRows {
			m.Forget(id)
		}
		return m.Status(id)
	}
	old := m.Status(id)
	if old.address != d.Address {
		old = Status{State: "unknown"}
	}
	now := time.Now().Unix()
	probe := m.cfg.Bool("SCRCPY_CODEC_PROBE", true)
	// A direct stream never needs codec-probe.jar or scrcpy --list-encoders.
	if probe && framebus.Directory(m.cfg, d.Address) != "" && framebus.VideoEnabled(m.Encoder(id), d.Address) {
		probe = false
	}
	ttl := m.cfg.Int("cache_seconds", 86400)
	if old.Codec == nil {
		ttl = m.cfg.Int("retry_seconds", 300)
	}
	discover := probe && (force || (capture || m.cfg.Bool("ADB_AUTOCONNECT", true)) && (!old.OK || now-old.codecAt >= int64(ttl)))
	if !force && !discover && probe == old.probeEnabled && old.OK && d.Enabled && old.Checked != nil && now-*old.Checked < int64(max(1, m.cfg.Int("ADB_RECONNECT_BACKOFF", 5))) {
		return old
	}
	st := m.probe(ctx, d, connect)
	st.probeEnabled = probe
	if st.OK && probe {
		if old.OK {
			st.Codec = old.Codec
			st.codecAt = old.codecAt
			st.fingerprint = old.fingerprint
		}
		if discover {
			if fingerprint, err := m.ADB.Command(ctx, d.Address, 2*time.Second, "shell", "getprop", "ro.build.fingerprint"); err == nil {
				st.fingerprint = strings.TrimSpace(fingerprint)
			} else {
				st.fingerprint = ""
			}
			st.Codec = m.codec(ctx, d, st.fingerprint, force)
			st.codecAt = now
		}
	}
	latest, e := m.Get(id)
	if ctx.Err() != nil || e != nil || latest.Address != d.Address || latest.Enabled != d.Enabled {
		return m.Status(id)
	}
	now = time.Now().Unix()
	st.Checked = &now
	st.Seen = old.Seen
	if st.OK {
		st.Seen = &now
	}
	m.mu.Lock()
	m.status[id] = st
	m.mu.Unlock()
	if old.State != st.State && m.OnChange != nil {
		m.OnChange(latest, old, st)
	}
	return st
}

// CheckAll releases the SQLite cursor before launching the bounded worker pool.
func (m *Manager) CheckAll(ctx context.Context) {
	rows, e := m.DB.QueryContext(ctx, "SELECT id FROM devices")
	if e != nil {
		return
	}
	ids := map[string]bool{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) != nil {
			rows.Close()
			return
		}
		ids[id] = true
	}
	rows.Close()
	if rows.Err() != nil {
		return
	}
	m.mu.Lock()
	for id := range m.status {
		if !ids[id] {
			delete(m.status, id)
			delete(m.lists, id)
		}
	}
	m.mu.Unlock()
	jobs := make(chan string, len(ids))
	for id := range ids {
		jobs <- id
	}
	close(jobs)
	var wg sync.WaitGroup
	for range min(len(ids), 32, max(1, m.cfg.Int("ADB_HEARTBEAT_CONCURRENCY", 4))) {
		wg.Go(func() {
			for id := range jobs {
				if ctx.Err() != nil {
					return
				}
				m.Check(ctx, id, false)
			}
		})
	}
	wg.Wait()
}

// Monitor refreshes the heartbeat interval between sweeps and stops every child command on shutdown.
func (m *Manager) Monitor(ctx context.Context) {
	for ctx.Err() == nil {
		m.CheckAll(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Duration(max(3, m.cfg.Int("ADB_HEARTBEAT_INTERVAL", 15))) * time.Second):
		}
	}
}
