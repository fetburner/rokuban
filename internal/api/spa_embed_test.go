package api

import (
	"bytes"
	"embed"
	"io"
	"io/fs"
	"net/http"
	"testing"
	"time"
)

// embeddedDist は本番の go:embed と同じ型（embed.FS）で、固定の小さな dist を持つ。
//
//go:embed testdata/dist
var embeddedDist embed.FS

// TestEmbeddedSPAZeroModTime は embed.FS の実物で、ModTime がゼロのまま条件付き GET が 200 になることを確認する。
func TestEmbeddedSPAZeroModTime(t *testing.T) {
	dist := embeddedSPADist(t)
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)
	const path = "assets/app-Abc12345.js"
	info, err := fs.Stat(dist, path)
	if err != nil {
		t.Fatal(err)
	}
	if !info.ModTime().IsZero() {
		t.Fatalf("embed.FS ModTime = %v, want zero (the premise of this test)", info.ModTime())
	}

	req, _ := http.NewRequest(http.MethodGet, server.URL+"/"+path, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set("If-Modified-Since", time.Date(2026, time.December, 1, 10, 30, 0, 0, time.UTC).Format(http.TimeFormat))
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (ModTime is zero, so no 304)", resp.StatusCode)
	}
	assertVaryAcceptEncoding(t, resp.Header)
	assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	want, err := fs.ReadFile(dist, path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(testGunzip(t, body), want) {
		t.Fatal("decoded gzip body differs from the embedded JS")
	}
}

// TestEmbeddedSPAIdentityRange は embed.FS の実物で、identity の Range が正しい 4 バイトを返すことを確認する。
func TestEmbeddedSPAIdentityRange(t *testing.T) {
	dist := embeddedSPADist(t)
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)
	const path = "assets/app-Abc12345.js"
	want, err := fs.ReadFile(dist, path)
	if err != nil {
		t.Fatal(err)
	}

	req, _ := http.NewRequest(http.MethodGet, server.URL+"/"+path, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set("Range", "bytes=2-5")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("status = %d, want 206", resp.StatusCode)
	}
	assertValue(t, resp.Header.Get("Content-Encoding"), "")
	body, err := io.ReadAll(resp.Body)
	if err != nil || !bytes.Equal(body, want[2:6]) {
		t.Fatalf("Range body = %q, err = %v, want %q", body, err, want[2:6])
	}
}

// embeddedSPADist は testdata/dist を embed.FS から切り出す。
func embeddedSPADist(t *testing.T) fs.FS {
	t.Helper()
	dist, err := fs.Sub(embeddedDist, "testdata/dist")
	if err != nil {
		t.Fatal(err)
	}
	return dist
}
