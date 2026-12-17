package tsstat

import (
	"errors"
	"io"
)

// ErrNotTransportStream reports that the bytes are not a packet-aligned MPEG-2
// transport stream. It is the format contract that keeps another format's bytes
// from producing TS statistics.
var ErrNotTransportStream = errors.New("not a transport stream")

const (
	tsPacketSize = 188
	tsSyncByte   = 0x47
)

// NewValidatingReader wraps r and rejects bytes that are not aligned on 188-byte
// packet boundaries carrying the sync byte.
//
// Every full packet's first byte must be 0x47. Without this check Counter resyncs
// on any 0x47, so a TLV-like stream or random bytes can yield plausible-looking
// statistics ((1/256)^n for n packets beginning with 0x47). A short stream with no
// full packet is not transport stream. A trailing partial packet is accepted:
// abrupt recordings can end mid-packet, and the bytes are not another format.
//
// The validation costs one comparison per packet boundary and reads no extra bytes.
func NewValidatingReader(r io.Reader) io.Reader {
	return &validatingReader{reader: r}
}

type validatingReader struct {
	reader io.Reader
	offset int64
}

func (r *validatingReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	for i := range n {
		if (r.offset+int64(i))%tsPacketSize == 0 && p[i] != tsSyncByte {
			return i, ErrNotTransportStream
		}
	}
	r.offset += int64(n)
	if errors.Is(err, io.EOF) && r.offset < tsPacketSize {
		return n, ErrNotTransportStream
	}
	return n, err
}
