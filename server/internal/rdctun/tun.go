// Package rdctun selects a single running RDC TUN. It never configures
// network interfaces, imports RDC settings or obtains a device credential.
package rdctun

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

type Endpoint struct {
	Name string
	IP   netip.Addr
}

func Valid(name string, p netip.Prefix) bool {
	if !p.IsValid() || p.Bits() != 24 || !p.Addr().Is4() {
		return false
	}
	a := p.Addr().As4()
	if a[0] != 10 || a[1] != 126 || a[2] == 0 || a[2] == 255 || a[3] < 2 || a[3] == 255 {
		return false
	}
	if a[2] == 126 {
		return name == "rds-p2p"
	}
	return name == fmt.Sprintf("rds-%d", a[2])
}

func Find(selected string) (Endpoint, bool) {
	var ep Endpoint
	itfs, e := net.Interfaces()
	if e != nil {
		return ep, false
	}
	for _, i := range itfs {
		if (selected != "" && selected != i.Name) || !strings.HasPrefix(i.Name, "rds-") || i.Flags&net.FlagUp == 0 {
			continue
		}
		b, e := os.ReadFile(filepath.Join("/sys/class/net", i.Name, "tun_flags"))
		if e != nil {
			continue
		}
		flags, e := strconv.ParseUint(strings.TrimSpace(string(b)), 0, 32)
		if e != nil || flags&1 == 0 {
			continue
		}
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			p, e := netip.ParsePrefix(a.String())
			if e == nil && Valid(i.Name, p) {
				if ep.Name != "" {
					return Endpoint{}, false
				}
				ep = Endpoint{i.Name, p.Addr()}
			}
		}
	}
	return ep, ep.Name != ""
}

func (ep Endpoint) Allows(raw string) bool {
	a, e := netip.ParseAddrPort(raw)
	if e != nil || a.Addr() == ep.IP || !ep.IP.Is4() {
		return false
	}
	return Valid(ep.Name, netip.PrefixFrom(a.Addr(), 24)) && netip.PrefixFrom(ep.IP, 24).Contains(a.Addr())
}

type listener struct {
	net.Listener
	endpoint Endpoint
}

func (l listener) Accept() (net.Conn, error) {
	for {
		c, e := l.Listener.Accept()
		if e != nil {
			return nil, e
		}
		if l.endpoint.Allows(c.RemoteAddr().String()) {
			return c, nil
		}
		c.Close()
	}
}

// Only select loopback when an operator explicitly configured a userspace-only RDC.
func Local(noTun, running bool) (Endpoint, bool) {
	if !noTun || !running {
		return Endpoint{}, false
	}
	return Endpoint{IP: netip.MustParseAddr("127.0.0.1")}, true
}

func Active(iface string) (Endpoint, bool) {
	if runtime.GOOS != "linux" {
		return Endpoint{}, false
	}
	if os.Getenv("SG_RDC_NO_TUN") == "1" {
		return Local(true, Running("/proc"))
	}
	return Find(iface)
}

func (ep Endpoint) Listen() (net.Listener, error) {
	if ep.Name == "" && ep.IP == netip.MustParseAddr("127.0.0.1") {
		return net.Listen("tcp4", "127.0.0.1:15788")
	}
	if !Valid(ep.Name, netip.PrefixFrom(ep.IP, 24)) {
		return nil, errors.New("invalid RDC TUN")
	}
	var cfg net.ListenConfig
	cfg.Control = bindDevice(ep.Name)
	l, err := cfg.Listen(context.Background(), "tcp4", net.JoinHostPort(ep.IP.String(), "15788"))
	if err != nil {
		return nil, err
	}
	return listener{l, ep}, nil
}

func Scoped(l net.Listener) bool { _, ok := l.(listener); return ok }

// Read process names only. External mode never reads RDC arguments or credentials.
func Running(proc string) bool {
	entries, err := os.ReadDir(proc)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if pid, err := strconv.Atoi(entry.Name()); err != nil || pid < 1 {
			continue
		}
		name, err := os.ReadFile(filepath.Join(proc, entry.Name(), "comm"))
		if err == nil && strings.TrimSuffix(string(name), "\n") == "rdc" {
			return true
		}
	}
	return false
}

// PrivateDir restricts the adapter socket and heartbeat to a dedicated mount.
func PrivateDir(dir string) bool {
	if !filepath.IsAbs(dir) {
		return false
	}
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() {
		return false
	}
	return runtime.GOOS == "windows" || st.Mode().Perm() == 0700 || st.Mode().Perm() == 0770
}
