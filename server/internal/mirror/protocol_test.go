package mirror

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"io"
	"testing"
	"testing/iotest"
)

// TestWireContract uses the exact Python reference bytes in tools/check_migration.py.
func TestWireContract(t *testing.T) {
	p := Frame{Key: true, Config: true, Reset: true, Seq: 1, Generation: 2, Arrival: 3, Width: 1280, Height: 720, Data: []byte{0, 0, 0, 1, 0x65}}
	if hex.EncodeToString(p.Encode()) != "534756320107002000000001000000020000000000000003050002d0000000050000000165" {
		t.Fatal("SGV2 wire contract")
	}
}

// streamFixture packs two scrcpy versions with an AVCC configuration, IDR and delta frame.
func streamFixture(version, mode string) []byte {
	var stream bytes.Buffer
	if mode == "protocol" {
		stream.Write(make([]byte, 64))
		stream.WriteString("h264")
	}
	put := func(n uint32) { binary.Write(&stream, binary.BigEndian, n) }
	flag := uint64(1) << 63
	if version == "5.1" {
		flag >>= 1
		put(1 << 31)
	}
	if mode == "protocol" || version == "5.1" {
		put(1280)
		put(720)
	}
	frame := func(flags uint64, data []byte) {
		binary.Write(&stream, binary.BigEndian, flags)
		put(uint32(len(data)))
		stream.Write(data)
	}
	frame(flag, []byte{1, 100, 0, 31, 255, 225, 0, 2, 0x67, 0x11, 1, 0, 2, 0x68, 0x22})
	frame(flag>>1|111, []byte{0, 0, 0, 2, 0x65, 0x80})
	frame(222, []byte{0, 0, 1, 0x41, 0x80})
	return stream.Bytes()
}

// TestFramedVideo covers header fragmentation, dimensions, config replay and dropped invalid lengths.
func TestFramedVideo(t *testing.T) {
	for _, version := range []string{"3.1", "5.1"} {
		for _, mode := range []string{"raw", "protocol"} {
			stream := streamFixture(version, mode)
			var frames []Frame
			e := ReadStream(iotest.OneByteReader(bytes.NewReader(stream)), version, mode, func(p Frame) { frames = append(frames, p) })
			if e != io.EOF || len(frames) != 2 {
				t.Fatal(version, mode, e, len(frames))
			}
			a, b := frames[0], frames[1]
			if !a.Key || !a.Config || !a.Reset || a.PTS != 111 || a.Generation == 0 || b.Seq != a.Seq+1 || b.Key || b.Reset || b.PTS != 222 || !bytes.Contains(a.Data, []byte{0x67, 0x11}) {
				t.Fatal(a, b)
			}
			if (mode == "protocol" || version == "5.1") && (a.Width != 1280 || a.Height != 720) {
				t.Fatal("dimensions", a)
			}
		}
	}
	if e := ReadStream(bytes.NewReader(make([]byte, 12)), "3.1", "raw", func(Frame) { t.Fatal("empty frame") }); e == nil || e == io.EOF {
		t.Fatal(e)
	}
}

// TestLegacyAndControl covers split Annex-B markers and the restricted browser control vocabulary.
func TestLegacyAndControl(t *testing.T) {
	b := []byte{0, 0, 0, 1, 0x67, 9, 0, 0, 1, 0x68, 7, 0, 0, 1, 0x65, 0x80, 0, 0, 0, 1, 0x41, 0x80}
	var chunks []Frame
	ReadStream(iotest.OneByteReader(bytes.NewReader(b)), "5.1", "legacy", func(p Frame) { chunks = append(chunks, p) })
	if len(chunks) != 4 || !chunks[2].Key || !chunks[0].Config || !chunks[2].Legacy {
		t.Fatal(chunks)
	}
	scroll := make([]byte, 21)
	scroll[0] = 3
	scroll[9] = 1
	scroll[11] = 1
	be.PutUint16(scroll[13:], 160)
	be.PutUint16(scroll[15:], 65504)
	wire := ControlWire(scroll, "5.1")
	if be.Uint16(wire[13:]) != 10 || int16(be.Uint16(wire[15:])) != -2 || be.Uint16(scroll[13:]) != 160 {
		t.Fatal("5.1 scroll")
	}
	touch := make([]byte, 32)
	touch[0] = 2
	touch[18] = 5
	touch[20] = 3
	for _, b := range [][]byte{{4, 0}, {7}, {1, 0, 0, 0, 1, 'x'}, touch} {
		if !ValidControl(b) {
			t.Fatal(b)
		}
	}
	for _, b := range [][]byte{nil, {8}, {4, 2}, {1, 0, 0, 0, 1, 0xff}, {1, 0, 0, 0, 1}, {5, 0}, touch[:30], {13, 1, 2}, {17, 1}} {
		if ValidControl(b) {
			t.Fatal(b)
		}
	}
}

// TestMultiplePictures separates first macroblocks while retaining multi-slice pictures.
func TestMultiplePictures(t *testing.T) {
	data := []byte{0, 0, 1, 0x41, 0x80, 0, 0, 1, 0x41, 0x40, 0, 0, 1, 0x41, 0x80}
	raw := make([]byte, 12)
	be.PutUint32(raw[8:], uint32(len(data)))
	var sizes []int
	ReadStream(bytes.NewReader(append(raw, data...)), "3.1", "raw", func(p Frame) { sizes = append(sizes, len(p.Data)) })
	if len(sizes) != 2 || sizes[0] != 10 || sizes[1] != 5 {
		t.Fatal(sizes)
	}
}
