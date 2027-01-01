package api

import (
	"bytes"
	"image"
	"image/jpeg"
	"image/png"
	"net/http"

	"github.com/Ange-Katrina/ScrcpyGate/server/internal/framebus"
)

// A full resolution screenshot belongs to a live viewer. The workbench can
// separately request a small, one-off administrator preview without starting video.
func (s *Server) frameBusImage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	d, ok := s.mediaDevice(w, r, false)
	if !ok {
		return
	}
	var p struct {
		Client  string `json:"client_id"`
		Preview bool   `json:"preview"`
	}
	if !body(w, r, &p) {
		return
	}
	u := current(r)
	if p.Preview && u.Role != "admin" {
		fail(w, 403, "admin required")
		return
	}
	watching := func() bool {
		if p.Preview {
			return true
		}
		session := s.mirrors.Session(d.ID)
		if session == nil || p.Client == "" {
			return false
		}
		name, _ := session.Controller(p.Client)
		return name == u.Name
	}
	if !watching() {
		fail(w, 409, "viewer not active")
		return
	}
	dir := framebus.Directory(s.cfg, d.Address)
	if dir == "" {
		fail(w, 503, "capture unavailable")
		return
	}
	select {
	case s.frameSlots <- struct{}{}:
		defer func() { <-s.frameSlots }()
	default:
		fail(w, 429, "capture busy")
		return
	}
	u.action = "mirror_frame"
	img, err := framebus.Capture(dir)
	if err != nil {
		fail(w, 503, "capture unavailable")
		return
	}
	if r.Context().Err() != nil {
		return
	}
	var buf bytes.Buffer
	typ := "image/png"
	if p.Preview {
		typ = "image/jpeg"
		err = jpeg.Encode(&buf, thumbnail(img), &jpeg.Options{Quality: 78})
	} else {
		enc := png.Encoder{CompressionLevel: png.BestSpeed}
		err = enc.Encode(&buf, img)
	}
	if err != nil {
		fail(w, 503, "capture unavailable")
		return
	}
	latest, e := s.devices.Get(d.ID)
	if e != nil || latest.Address != d.Address || !s.sessionValid(u) || !s.canDevice(u.Name, d.ID, false) || !watching() {
		fail(w, 403, "device denied")
		return
	}
	w.Header().Set("Content-Type", typ)
	w.Write(buf.Bytes())
}

func thumbnail(src *image.RGBA) *image.RGBA {
	w, h := src.Rect.Dx(), src.Rect.Dy()
	longest := max(w, h)
	if longest <= 480 {
		return src
	}
	tw, th := max(1, w*480/longest), max(1, h*480/longest)
	dst := image.NewRGBA(image.Rect(0, 0, tw, th))
	for y := range th {
		for x := range tw {
			dst.SetRGBA(x, y, src.RGBAAt(x*w/tw, y*h/th))
		}
	}
	return dst
}
