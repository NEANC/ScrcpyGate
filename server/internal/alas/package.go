// Package alas builds an offline companion solely from explicitly embedded public files.
package alas

import (
	"archive/zip"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
)

//go:embed bundle/launcher.py bundle/start.sh bundle/start.cmd bundle/compose.override.yaml bundle/README.md bundle/overlay/sitecustomize.py bundle/overlay/scrcpygate_runtime.py
var bundle embed.FS
var files = []string{"launcher.py", "start.sh", "start.cmd", "compose.override.yaml", "README.md", "overlay/sitecustomize.py", "overlay/scrcpygate_runtime.py"}

// Version reads the companion's version without loading a Python interpreter.
func Version() string {
	data, _ := bundle.ReadFile("bundle/overlay/scrcpygate_runtime.py")
	match := regexp.MustCompile(`(?m)^VERSION = "([0-9]+\.[0-9]+\.[0-9]+)"`).FindSubmatch(data)
	if len(match) != 2 {
		return ""
	}
	return string(match[1])
}

// Package writes the same deterministic ZIP for the image build and authenticated HTTP route.
func Package(out io.Writer) error {
	z := zip.NewWriter(out)
	hashes := map[string]string{}
	for _, name := range files {
		data, e := bundle.ReadFile("bundle/" + name)
		if e != nil {
			return e
		}
		hashes[name] = fmt.Sprintf("%x", sha256.Sum256(data))
		header := &zip.FileHeader{Name: name, Method: zip.Deflate}
		if name == "start.sh" {
			header.SetMode(0755)
		} else {
			header.SetMode(0644)
		}
		w, e := z.CreateHeader(header)
		if e != nil {
			return e
		}
		if _, e = w.Write(data); e != nil {
			return e
		}
	}
	w, e := z.Create("manifest.json")
	if e != nil {
		return e
	}
	if e = json.NewEncoder(w).Encode(map[string]any{"version": Version(), "sha256": hashes}); e != nil {
		return e
	}
	return z.Close()
}
