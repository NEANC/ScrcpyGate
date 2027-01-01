package api

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/storage"
)

type rdsWorker struct {
	listener net.Listener
	cancel   context.CancelFunc
	done     chan struct{}
}

func (c *rdsClient) command(ctx context.Context, args ...string) (*exec.Cmd, error) {
	dir, err := os.MkdirTemp("", "sg-rds-")
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, c.helper, args...)
	cmd.Dir = dir
	cmd.Env = []string{"HOME=" + dir, "TMPDIR=" + dir, "PATH=" + filepath.Dir(c.helper)}
	cmd.Stderr = io.Discard
	cmd.WaitDelay = 4 * time.Second
	return cmd, nil
}

func rdsInput(code string) []byte {
	b, _ := json.Marshal(map[string]string{"role": "gate", "code": code})
	return append(b, '\n')
}

// --check validates the invite offline. Never echo arbitrary worker diagnostics.
func (c *rdsClient) check(ctx context.Context, w http.ResponseWriter, code string) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd, err := c.command(ctx, "--check")
	if err == nil {
		defer os.RemoveAll(cmd.Dir)
		cmd.Stdin = bytes.NewReader(rdsInput(code))
		out, runErr := cmd.Output()
		var event rdsStatus
		if json.Unmarshal(out, &event) == nil {
			if runErr == nil && event.State == "validated" {
				return true
			}
			if event.State == "error" {
				fail(w, 400, "RDS 加入码或设备密钥无效或已过期，请重新获取。")
				return false
			}
		}
	}
	fail(w, 503, "无法校验 RDS 密钥，请检查服务器的 RDS 组件。")
	return false
}

func (s *Server) startRDS(code, stored string) {
	c := &s.rds
	ctx, cancel := context.WithCancel(context.Background())
	cmd, err := c.command(ctx)
	if err != nil {
		cancel()
		c.failure("无法创建 RDS 工作目录。")
		return
	}
	started := false
	defer func() {
		if !started {
			cancel()
			os.RemoveAll(cmd.Dir)
			c.failure("无法启动 RDS，请检查服务器组件及本机端口 15788。")
		}
	}()
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return
	}
	listener, err := net.Listen("tcp4", c.address)
	if err != nil {
		stdin.Close()
		stdout.Close()
		return
	}
	// Sending EOF lets the helper stop its own mesh child. CommandContext
	// kills only this child after WaitDelay if graceful shutdown stalls.
	cmd.Cancel = stdin.Close
	if err = cmd.Start(); err != nil {
		listener.Close()
		return
	}
	started = true
	worker := &rdsWorker{listener: listener, cancel: cancel, done: make(chan struct{})}
	c.worker = worker
	c.status.Store(&rdsStatus{State: "starting"})
	srv := s.rdsHTTP(ctx, listener, cancel)
	go func() {
		defer close(worker.done)
		defer os.RemoveAll(cmd.Dir)
		if _, err := stdin.Write(rdsInput(code)); err == nil {
			s.readRDS(stdout, code, stored)
		}
		cancel()
		srv.Close()
		stdout.Close()
		cmd.Wait()
		if c.status.Load().State != "error" {
			c.failure("RDS 客户端已退出，请重新连接。")
		}
	}()
}

func (s *Server) readRDS(out io.Reader, code, stored string) {
	c := &s.rds
	in := bufio.NewScanner(out)
	var device string
	for in.Scan() {
		var event struct {
			rdsStatus
			Code string `json:"code"`
		}
		if json.Unmarshal(in.Bytes(), &event) != nil {
			continue
		}
		switch event.State {
		case "credential":
			join := strings.HasPrefix(code, "rds_") || strings.HasPrefix(code, "RDS3.")
			if !join || device != "" || !validRDSInput(event.Code) || !strings.HasPrefix(event.Code, "RDS2.") {
				c.failure("RDS 返回的设备密钥无效。")
				return
			}
			device = event.Code
			raw, err := s.sealRDS(rdsCredential{Code: device, JoinHash: storage.Digest(code)})
			if err == nil {
				// A closing worker must never restore a forgotten or replaced credential.
				_, err = s.db.Exec("UPDATE settings SET value=? WHERE key='rds_invite' AND value=?", raw, stored)
			}
			if err != nil {
				c.failure("无法保存 RDS 设备密钥，请检查加密设置和存储。")
				return
			}
			continue
		case "starting", "approval", "waiting", "online", "error":
		default:
			continue
		}
		info := event.rdsStatus
		for _, v := range []*string{&info.Message, &info.Name, &info.Domain, &info.Group, &info.Transport, &info.Fingerprint} {
			if strings.Contains(*v, code) || device != "" && strings.Contains(*v, device) {
				*v = ""
			}
		}
		c.status.Store(&info)
		if info.State == "error" {
			return
		}
	}
}
