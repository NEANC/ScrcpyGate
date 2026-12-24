// Package mirror translates scrcpy video and control streams for the existing workbench.
package mirror

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"time"
	"unicode/utf8"
)

const (
	maxNAL    = 8 << 20
	maxFrame  = 16 << 20
	maxPacket = 24 << 20
)

var invalidStream = errors.New("invalid scrcpy packet")
var be = binary.BigEndian
var prefix = []byte{0, 0, 0, 1}
var clockStart = time.Now()

type Frame struct {
	Data                       []byte
	Seq, Generation            uint32
	PTS, Arrival               uint64
	Width, Height              uint16
	Key, Config, Reset, Legacy bool
}

// Encode packs a complete SGV2 access unit or keeps a legacy Annex-B NAL as is.
func (p Frame) Encode() []byte {
	if p.Legacy {
		return p.Data
	}
	if len(p.Data) == 0 || len(p.Data) > maxPacket-32 {
		return nil
	}
	b := make([]byte, 32+len(p.Data))
	copy(b, "SGV2")
	b[4] = 1
	b[7] = 32
	if p.Key {
		b[5] |= 1
	}
	if p.Config {
		b[5] |= 2
	}
	if p.Reset {
		b[5] |= 4
	}
	be.PutUint32(b[8:], p.Seq)
	be.PutUint32(b[12:], p.Generation)
	be.PutUint64(b[16:], p.Arrival)
	be.PutUint16(b[24:], p.Width)
	be.PutUint16(b[26:], p.Height)
	be.PutUint32(b[28:], uint32(len(p.Data)))
	copy(b[32:], p.Data)
	return b
}

// marker locates either three-byte or four-byte Annex-B start codes.
func marker(data []byte) (int, int) {
	i := bytes.Index(data, prefix[1:])
	if i < 0 {
		return -1, 0
	}
	if i > 0 && data[i-1] == 0 {
		return i - 1, 4
	}
	return i, 3
}

// annexB converts AVCDecoderConfigurationRecord and length-prefixed samples into Annex-B.
func annexB(data []byte, config bool) []byte {
	if bytes.HasPrefix(data, prefix) || bytes.HasPrefix(data, prefix[1:]) {
		return data
	}
	var out []byte
	if config && len(data) > 6 && data[0] == 1 {
		count := int(data[5] & 31)
		data = data[6:]
		for group := range 2 {
			if group == 1 {
				if len(data) < 1 {
					return nil
				}
				count = int(data[0])
				data = data[1:]
			}
			for range count {
				if len(data) < 2 {
					return nil
				}
				n := int(be.Uint16(data))
				data = data[2:]
				if n < 1 || n > len(data) {
					return nil
				}
				out = append(out, prefix...)
				out = append(out, data[:n]...)
				data = data[n:]
			}
		}
		return out
	}
	for len(data) > 0 {
		if len(data) < 4 {
			return nil
		}
		n := int(be.Uint32(data))
		data = data[4:]
		if n < 1 || n > len(data) || n > maxNAL {
			return nil
		}
		out = append(out, prefix...)
		out = append(out, data[:n]...)
		data = data[n:]
	}
	return out
}

type decoder struct {
	sps, pps, signature []byte
	width, height       uint16
	seq, generation     uint32
	emit                func(Frame)
}

// unit classifies NALs, carries SPS/PPS across packets and only marks a decodable IDR as a keyframe.
func (d *decoder) unit(data []byte, pts uint64, config, legacy bool) error {
	start, size := marker(data)
	if start != 0 {
		return invalidStream
	}
	var idr, vcl, hasSPS, hasPPS bool
	base := 0
	for offset := 0; offset < len(data); {
		begin := offset + size
		if begin >= len(data) {
			break
		}
		next, newSize := marker(data[begin:])
		end := len(data)
		if next >= 0 {
			end = begin + next
		}
		if end-begin > maxNAL {
			return invalidStream
		}
		kind := data[begin] & 31
		if !legacy && vcl && (kind == 9 || kind == 7 || kind == 8 || kind >= 1 && kind <= 5 && begin+1 < end && data[begin+1]&128 != 0) {
			if e := d.picture(data[base:offset], pts, idr, hasSPS, hasPPS, false); e != nil {
				return e
			}
			base = offset
			idr = false
			vcl = false
			hasSPS = false
			hasPPS = false
		}
		switch kind {
		case 7:
			d.sps = bytes.Clone(data[offset:end])
			hasSPS = true
		case 8:
			d.pps = bytes.Clone(data[offset:end])
			hasPPS = true
		case 5:
			idr = true
			vcl = true
		case 1, 2, 3, 4:
			vcl = true
		}
		offset = end
		size = newSize
	}
	if !legacy && config && !(hasSPS && hasPPS) {
		d.sps = nil
		d.pps = nil
		return nil
	}
	if !legacy && !vcl {
		return nil
	}
	return d.picture(data[base:], pts, idr, hasSPS, hasPPS, legacy)
}

// picture prepends missing decoder state only at an IDR boundary.
func (d *decoder) picture(data []byte, pts uint64, idr, hasSPS, hasPPS, legacy bool) error {
	p := Frame{Legacy: legacy, Data: data, PTS: pts, Width: d.width, Height: d.height, Arrival: uint64(time.Since(clockStart).Microseconds()), Config: hasSPS || hasPPS}
	if idr && len(d.sps) > 0 && len(d.pps) > 0 {
		p.Key = true
		if len(d.signature) != len(d.sps)+len(d.pps) || !bytes.HasPrefix(d.signature, d.sps) || !bytes.HasSuffix(d.signature, d.pps) {
			d.signature = append(bytes.Clone(d.sps), d.pps...)
			d.generation++
			p.Reset = true
		}
		if !legacy && (!hasSPS || !hasPPS) {
			if len(d.signature)+len(data) > maxPacket-32 {
				return invalidStream
			}
			p.Data = append(bytes.Clone(d.signature), data...)
			p.Config = true
		}
	}
	d.seq++
	p.Seq = d.seq
	p.Generation = d.generation
	d.emit(p)
	return nil
}

// legacy splits across arbitrary TCP boundaries while retaining at most one partial NAL.
func (d *decoder) legacy(r io.Reader) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), maxNAL+8)
	searched := 0
	sc.Split(func(data []byte, eof bool) (int, []byte, error) {
		pos, n := marker(data)
		if pos < 0 {
			if eof {
				return len(data), nil, nil
			}
			return max(0, len(data)-3), nil, nil
		}
		if pos > 0 {
			return pos, nil, nil
		}
		from := max(n, searched)
		if next, _ := marker(data[from:]); next >= 0 {
			searched = 0
			return from + next, data[:from+next], nil
		}
		searched = max(0, len(data)-3)
		if eof {
			return len(data), data, nil
		}
		return 0, nil, nil
	})
	for sc.Scan() {
		if e := d.unit(bytes.Clone(sc.Bytes()), 0, false, true); e != nil {
			return e
		}
	}
	if e := sc.Err(); e != nil {
		return e
	}
	return io.EOF
}

// dimensions handles both the 3.1 codec header and 5.1 session/rotation records.
func (d *decoder) dimensions(data []byte) {
	w, h := be.Uint32(data), be.Uint32(data[4:])
	if w > 0 && w <= 65535 && h > 0 && h <= 65535 {
		d.width = uint16(w)
		d.height = uint16(h)
	}
}

// ReadStream consumes the video channel after the transport's dummy byte handshake.
func ReadStream(r io.Reader, version, mode string, emit func(Frame)) error {
	d := decoder{emit: emit}
	if version != "3.1" && version != "5.1" {
		return invalidStream
	}
	var header [12]byte
	switch mode {
	case "legacy":
		return d.legacy(r)
	case "protocol":
		if _, e := io.CopyN(io.Discard, r, 64); e != nil {
			return e
		}
		if _, e := io.ReadFull(r, header[:4]); e != nil {
			return e
		}
		if string(header[:4]) != "h264" {
			return invalidStream
		}
		if version == "3.1" {
			if _, e := io.ReadFull(r, header[:8]); e != nil {
				return e
			}
			d.dimensions(header[:8])
		}
	case "raw":
	default:
		return invalidStream
	}
	config := uint64(1) << 63
	if version == "5.1" {
		config >>= 1
	}
	for {
		if _, e := io.ReadFull(r, header[:]); e != nil {
			return e
		}
		flags := be.Uint64(header[:8])
		if version == "5.1" && flags>>63 != 0 {
			d.dimensions(header[4:])
			continue
		}
		size := be.Uint32(header[8:])
		if size == 0 || size > maxFrame {
			return invalidStream
		}
		data := make([]byte, size)
		if _, e := io.ReadFull(r, data); e != nil {
			return e
		}
		isConfig := flags&config != 0
		if e := d.unit(annexB(data, isConfig), flags&((config>>1)-1), isConfig, false); e != nil {
			return e
		}
	}
}

// ValidControl accepts the browser's fixed scrcpy operations and bounded UTF-8 text only.
func ValidControl(b []byte) bool {
	if len(b) == 0 || len(b) > 4110 {
		return false
	}
	switch b[0] {
	case 0:
		return len(b) == 14 && b[1] <= 1
	case 1:
		return len(b) >= 5 && len(b) <= 305 && int(be.Uint32(b[1:])) == len(b)-5 && utf8.Valid(b[5:])
	case 2:
		return len(b) == 32 && b[1] <= 2 && be.Uint16(b[18:]) != 0 && be.Uint16(b[20:]) != 0
	case 3:
		return len(b) == 21 && be.Uint16(b[9:]) != 0 && be.Uint16(b[11:]) != 0
	case 4, 10:
		return len(b) == 2 && b[1] <= 1
	case 5, 6, 7:
		return len(b) == 1
	case 9:
		return len(b) >= 14 && b[9] <= 1 && int(be.Uint32(b[10:])) == len(b)-14 && utf8.Valid(b[14:])
	}
	return false
}

// ControlWire rescales signed 3.1 browser scroll deltas for scrcpy 5.1.
func ControlWire(payload []byte, version string) []byte {
	if version != "5.1" || len(payload) != 21 || payload[0] != 3 {
		return payload
	}
	out := bytes.Clone(payload)
	for _, offset := range []int{13, 15} {
		delta := int16(be.Uint16(payload[offset:]))
		be.PutUint16(out[offset:], uint16(int16(math.RoundToEven(float64(delta)/16))))
	}
	return out
}
