package api

import (
	"bytes"
	"github.com/Ange-Katrina/ScrcpyGate/server/internal/alas"
	"net/http"
)

// runtimePackage exports only embedded public resources, never the connected host's configuration.
func (s *Server) runtimePackage(w http.ResponseWriter, r *http.Request) {
	var b bytes.Buffer
	if e := alas.Package(&b); e != nil {
		fail(w, 500, "package unavailable")
		return
	}
	current(r).action = "alas_runtime_package"
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="scrcpygate-alas-`+alas.Version()+`.zip"`)
	w.Write(b.Bytes())
}
