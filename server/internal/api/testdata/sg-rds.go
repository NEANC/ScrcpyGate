// Test worker using the same one-line stdin and streaming stdout protocol as sg-rds.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

func main() {
	in := bufio.NewScanner(os.Stdin)
	var req struct{ Role, Code string }
	if !in.Scan() || json.Unmarshal(in.Bytes(), &req) != nil || req.Role != "gate" || os.Getenv("GATE_PRIVATE_TEST") != "" {
		os.Exit(1)
	}
	if req.Code == "invalid" {
		fmt.Println(`{"state":"error","message":"invalid"}`)
		os.Exit(1)
	}
	fmt.Println(`{"state":"validated"}`)
	if len(os.Args) == 2 && os.Args[1] == "--check" {
		return
	}
	if len(os.Args) != 1 {
		os.Exit(1)
	}
	exe, _ := os.Executable()
	dir := filepath.Dir(exe)
	if err := os.WriteFile("private.test", []byte("temporary"), 0600); err != nil {
		os.Exit(1)
	}
	switch req.Code {
	case "rds_sample":
		if _, err := os.Stat(filepath.Join(dir, "converted")); err == nil {
			os.Exit(1)
		}
		if err := os.WriteFile(filepath.Join(dir, "converted"), nil, 0600); err != nil {
			os.Exit(1)
		}
		fmt.Println(`{"state":"credential","code":"RDS2.syntheticDevice"}`)
		fmt.Println(`{"state":"approval","domain":"gate.rds","message":"rds_sample","secret":"RDS2.syntheticDevice"}`)
	case "RDS2.syntheticDevice":
		fmt.Println(`{"state":"online","name":"测试网关","domain":"gate.rds","group":"测试组","fingerprint":"1234","message":"RDS2.syntheticDevice","latencyMs":12,"transport":"TCP"}`)
	case "RDS2.exit":
		return
	default:
		os.Exit(1)
	}
	if in.Scan() || in.Err() != nil {
		os.Exit(1)
	}
	f, err := os.OpenFile(filepath.Join(dir, "stopped"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		os.Exit(1)
	}
	defer f.Close()
	working, _ := os.Getwd()
	fmt.Fprintln(f, working)
}
