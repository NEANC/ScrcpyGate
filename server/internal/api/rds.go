package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
)

const rdsCodeLimit = 4096

type rdsClient struct {
	mu              sync.Mutex // serializes admin changes, replacement and shutdown
	helper, address string
	rdcDir          string
	worker          *rdsWorker
	status          atomic.Pointer[rdsStatus]
	closed          bool
}

type rdsStatus struct {
	State       string `json:"state"`
	Message     string `json:"message,omitempty"`
	Name        string `json:"name,omitempty"`
	Domain      string `json:"domain,omitempty"`
	Group       string `json:"group,omitempty"`
	Transport   string `json:"transport,omitempty"`
	Latency     int    `json:"latencyMs,omitempty"`
	Expires     int64  `json:"expires,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

// The shared join code is replaced, not retained, after enrollment. Keep its
// digest inside the sealed envelope to recognize a repeated submission.
type rdsCredential struct {
	Code     string `json:"code"`
	JoinHash string `json:"joinHash,omitempty"`
}

func (s *Server) sealRDS(c rdsCredential) (string, error) {
	b, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	return s.db.Seal("d1:", string(b))
}

func (s *Server) unsealRDS(raw string) (rdsCredential, error) {
	var c rdsCredential
	b, err := s.db.Unseal("d1:", raw)
	if err != nil || json.Unmarshal([]byte(b), &c) != nil || !validRDSInput(c.Code) {
		return c, errors.New("RDS credential unavailable")
	}
	return c, nil
}

func validRDSInput(code string) bool {
	return code != "" && len(code) <= rdsCodeLimit && !strings.ContainsAny(code, "\r\n\x00")
}

func (s *Server) rdsConfig() (enabled, external bool, raw string, err error) {
	err = s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM settings WHERE key='rds_enabled' AND value='true'),
		EXISTS(SELECT 1 FROM settings WHERE key='rds_external' AND value='true'),
		COALESCE((SELECT value FROM settings WHERE key='rds_invite'),'')`).Scan(&enabled, &external, &raw)
	return
}

// Keep the integration optional, but leave saved settings accessible for recovery.
func (s *Server) rdsSupported() bool {
	c := &s.rds
	if c.rdcDir != "" || os.Getenv("SG_RDC_INTERFACE") != "" || os.Getenv("SG_RDC_NO_TUN") == "1" {
		return true
	}
	if st, err := os.Stat(c.helper); err == nil && st.Mode().IsRegular() {
		return true
	}
	enabled, external, raw, _ := s.rdsConfig()
	if enabled || external || raw != "" {
		return true
	}
	_, available := c.externalEndpoint()
	return available
}

func (s *Server) restoreRDS() {
	c := &s.rds
	if c.helper == "" {
		if exe, err := os.Executable(); err == nil {
			c.helper = filepath.Join(filepath.Dir(exe), "sg-rds")
			if runtime.GOOS == "windows" {
				c.helper += ".exe"
			}
		}
		c.address = "127.0.0.1:15788"
		c.rdcDir = os.Getenv("SG_RDC_DIR")
	}
	enabled, external, raw, err := s.rdsConfig()
	if err != nil || !enabled {
		return
	}
	if external {
		s.startExternalRDS()
		return
	}
	cred, err := s.unsealRDS(raw)
	if err != nil {
		c.failure("无法读取 RDS 设备密钥，请重新填写或检查加密密钥。")
		return
	}
	s.startRDS(cred.Code, raw)
}

func (c *rdsClient) failure(text string) {
	c.status.Store(&rdsStatus{State: "error", Message: text})
}

func (c *rdsClient) stop() {
	if c.worker != nil {
		c.worker.cancel()
		if c.worker.listener != nil {
			c.worker.listener.Close()
		}
		<-c.worker.done
		c.worker = nil
	}
	c.status.Store(nil)
}

func (c *rdsClient) close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	c.stop()
}

func (s *Server) rdsSettings(w http.ResponseWriter, r *http.Request) {
	action, code := "", ""
	if r.Method == "PUT" {
		var p M
		if !body(w, r, &p) {
			return
		}
		action, _ = p["action"].(string)
		if v, ok := p["code"]; ok {
			code, _ = v.(string)
			code = strings.TrimSpace(code)
			if action != "enable" || len(p) != 2 || !validRDSInput(code) {
				fail(w, 400, "请填写有效的 RDS 加入码或设备密钥。")
				return
			}
		} else if len(p) != 1 {
			fail(w, 400, "无效的 RDS 请求。")
			return
		}
		if action != "enable" && action != "disable" && action != "clear" && action != "restart" && action != "external" {
			fail(w, 400, "无效的 RDS 操作。")
			return
		}
	}

	c := &s.rds
	c.mu.Lock()
	defer c.mu.Unlock()
	enabled, external, raw, err := s.rdsConfig()
	if err != nil || c.closed {
		fail(w, 503, "无法读取 RDS 设置。")
		return
	}
	switch action {
	case "disable", "clear":
		changes := map[string]string{"rds_enabled": "false"}
		if action == "clear" {
			changes["rds_invite"] = ""
			changes["rds_external"] = "false"
			external = false
		}
		if s.db.Save(changes) != nil {
			fail(w, 503, "无法保存 RDS 设置。")
			return
		}
		c.stop()
		enabled = false
		if action == "clear" {
			raw = ""
		}
	case "external":
		if s.db.Save(map[string]string{"rds_enabled": "true", "rds_external": "true"}) != nil {
			fail(w, 503, "无法保存 RDS 设置。")
			return
		}
		if !enabled || !external {
			c.stop()
			s.restoreRDS()
		}
		enabled, external = true, true
	case "restart":
		if !enabled {
			fail(w, 400, "请先启用 RDS。")
			return
		}
		c.stop()
		s.restoreRDS()
	case "enable":
		if code == "" && raw == "" {
			fail(w, 400, "请先填写 RDS 加入码或设备密钥。")
			return
		}
		cred, readErr := s.unsealRDS(raw)
		reuse := code == "" || readErr == nil && (code == cred.Code || storage.Digest(code) == cred.JoinHash)
		changes := map[string]string{"rds_enabled": "true", "rds_external": "false"}
		if reuse {
			if readErr != nil {
				fail(w, 503, "无法读取 RDS 设备密钥，请重新填写。")
				return
			}
			// A retried request must not create a second approval or interrupt a live device.
			if live := c.status.Load(); enabled && !external && live != nil && live.State != "error" {
				break
			}
		} else {
			if !c.check(r.Context(), w, code) {
				return
			}
			raw, err = s.sealRDS(rdsCredential{Code: code})
			if err != nil {
				fail(w, 503, "无法加密 RDS 密钥，请检查服务器加密设置。")
				return
			}
			changes["rds_invite"] = raw
		}
		if s.db.Save(changes) != nil {
			fail(w, 503, "无法保存 RDS 设置。")
			return
		}
		// Drain final credential events before choosing the device to restart.
		c.stop()
		enabled, external = true, false
		s.restoreRDS()
	}
	if action != "" {
		current(r).action = "rds_" + action
	}
	status := rdsStatus{State: "disabled"}
	if enabled {
		if live := c.status.Load(); live != nil {
			status = *live
		} else {
			status = rdsStatus{State: "error", Message: "RDS 未运行，请重新连接。"}
		}
	}
	_, available := c.externalEndpoint()
	reply(w, 200, struct {
		Enabled           bool `json:"enabled"`
		Configured        bool `json:"configured"`
		External          bool `json:"external"`
		ExternalAvailable bool `json:"externalAvailable"`
		rdsStatus
	}{enabled, raw != "", external, available, status})
}
