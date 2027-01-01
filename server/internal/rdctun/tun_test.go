package rdctun

import (
	"net/netip"
	"os"
	"path/filepath"
	"testing"
)

func TestLoopbackModeIsExplicit(t *testing.T) {
	if _, ok := Local(false, false); ok {
		t.Fatal("unexpected fallback")
	}
	if _, ok := Local(true, false); ok {
		t.Fatal("RDC is stopped")
	}
	local, ok := Local(true, true)
	if !ok || !local.IP.IsLoopback() || local.Name != "" {
		t.Fatal(local)
	}
}
func TestOnlyAnExplicitRdcSubnet(t *testing.T) {
	for _, v := range []struct {
		name, ip string
		ok       bool
	}{
		{"rds-127", "10.126.127.2/24", true}, {"rds-p2p", "10.126.126.7/24", true},
		{"rds-128", "10.126.127.7/24", false}, {"eth0", "10.126.127.7/24", false},
		{"rds-127", "0.0.0.0/0", false}, {"rds-127", "192.168.127.1/24", false},
		{"rds-127", "10.126.127.4/16", false}, {"rds-127", "10.126.127.1/24", false},
	} {
		if Valid(v.name, netip.MustParsePrefix(v.ip)) != v.ok {
			t.Error(v.name, v.ip)
		}
	}
	ep := Endpoint{Name: "rds-127", IP: netip.MustParseAddr("10.126.127.3")}
	if !ep.Allows("10.126.127.7:1245") {
		t.Error("member rejected")
	}
	for _, peer := range []string{"10.126.126.7:1245", "192.168.1.2:5432", "10.126.127.3:1000", "127.0.0.1:3536", "10.126.127.1:5321", "10.126.127.255:3333"} {
		if ep.Allows(peer) {
			t.Error(peer)
		}
	}
}

func TestRDSExternalProcess(t *testing.T) {
	proc := t.TempDir()
	for pid, name := range map[string]string{"1": "rdc-agent", "2": "sg-rds", "self": "rdc", "888": "RDC"} {
		dir := filepath.Join(proc, pid)
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "comm"), []byte(name+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if Running(proc) {
		t.Fatal("non-RDC process qualified")
	}
	if err := os.WriteFile(filepath.Join(proc, "1", "comm"), []byte("rdc\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if !Running(proc) {
		t.Fatal("rdc not detected")
	}
}
