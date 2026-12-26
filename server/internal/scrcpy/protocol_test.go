package scrcpy

import (
	"bytes"
	"encoding/binary"
	"io"
	"testing"
)

// TestPacketBounds rejects corrupt lengths before allocation and distinguishes truncated streams.
func TestPacketBounds(t *testing.T) {
	for _, tc := range []struct {
		size uint32
		want error
	}{
		{0, ErrInvalidStream},
		{maxFrame + 1, ErrInvalidStream},
		{2, io.ErrUnexpectedEOF},
		{1, nil},
	} {
		raw := binary.BigEndian.AppendUint64(nil, 1<<62|1<<61|99)
		raw = binary.BigEndian.AppendUint32(raw, tc.size)
		r, err := Open(bytes.NewReader(append(raw, 1)), "5.1", false)
		if err != nil {
			t.Fatal(err)
		}
		p, err := r.ReadPacket()
		if err != tc.want || err == nil && (p.PTS != 99 || !p.Config || p.NewSession) {
			t.Fatal(tc.size, p, err)
		}
	}
}
