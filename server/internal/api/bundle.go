package api

import (
	"bytes"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"io"
	"net/http"
	"strconv"
)

// downloadReady consumes the small POST body before streaming a response on a closing HTTP/1 connection.
func downloadReady(w http.ResponseWriter, r *http.Request) bool {
	if _, e := io.Copy(io.Discard, http.MaxBytesReader(w, r.Body, 65536)); e != nil {
		fail(w, 413, "invalid download request")
		return false
	}
	return true
}

// runtimePackage exports only embedded public resources, never the connected host's configuration.
func (s *Server) runtimePackage(w http.ResponseWriter, r *http.Request) {
	if !downloadReady(w, r) {
		return
	}
	var b bytes.Buffer
	if e := alas.Package(&b); e != nil {
		fail(w, 500, "package unavailable")
		return
	}
	current(r).action = "alas_runtime_package"
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="scrcpygate-alas-`+alas.Version()+`.zip"`)
	w.Header().Set("Content-Length", strconv.Itoa(b.Len()))
	w.Write(b.Bytes())
}
