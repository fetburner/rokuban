package api

import (
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
)

// fileCounter は countingFS が数えた Open・Close・Read のバイト数。
type fileCounter struct {
	opened, closed, read atomic.Int64
}

// countingFS は Open したファイルを countingFile で包み、読んだバイト数と Open・Close の回数を数える。
type countingFS struct {
	fs.FS
	c *fileCounter
}

func (f countingFS) Open(name string) (fs.File, error) {
	file, err := f.FS.Open(name)
	if err != nil {
		return nil, err
	}
	f.c.opened.Add(1)
	return countingFile{File: file, c: f.c}, nil
}

// countingFile は Seek を持つので、io.ReadSeeker の経路を通る。
type countingFile struct {
	fs.File
	c *fileCounter
}

func (f countingFile) Read(p []byte) (int, error) {
	n, err := f.File.Read(p)
	f.c.read.Add(int64(n))
	return n, err
}

func (f countingFile) Seek(offset int64, whence int) (int64, error) {
	seeker, ok := f.File.(io.Seeker)
	if !ok {
		return 0, errors.New("countingFile: underlying file is not seekable")
	}
	return seeker.Seek(offset, whence)
}

func (f countingFile) Close() error {
	f.c.closed.Add(1)
	return f.File.Close()
}

// TestSPARangeReadsOnlyRequestedBytes は、Seek できるファイルを全体読みせずに配信することを確認する。
// ハンドラを直接呼ぶので、応答が終わった時点で Open・Close の数は確定している。
func TestSPARangeReadsOnlyRequestedBytes(t *testing.T) {
	content := []byte(strings.Repeat("0123456789abcdef", 4096)) // 64 KiB
	counter := &fileCounter{}
	dist := countingFS{
		FS: fstest.MapFS{"assets/big-Abc12345.js": {Data: content}},
		c:  counter,
	}
	req := httptest.NewRequest(http.MethodGet, "/assets/big-Abc12345.js", nil)
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("Range", "bytes=2-5")
	rec := httptest.NewRecorder()
	NewSPAHandler(dist).ServeHTTP(rec, req)

	if rec.Code != http.StatusPartialContent {
		t.Fatalf("status = %d, want 206", rec.Code)
	}
	if got := rec.Body.String(); got != string(content[2:6]) {
		t.Fatalf("Range body = %q, want %q", got, content[2:6])
	}
	// 4 バイトの Range に対して、全体（64 KiB）を読んでいないことを確かめる。
	if read := counter.read.Load(); read > 1024 {
		t.Fatalf("read %d bytes for a 4-byte Range of a %d-byte file, want at most 1024", read, len(content))
	}
	opened, closed := counter.opened.Load(), counter.closed.Load()
	if opened == 0 || opened != closed {
		t.Fatalf("opened = %d, closed = %d, want equal and non-zero", opened, closed)
	}
}
