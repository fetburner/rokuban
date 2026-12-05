package api

import (
	"bytes"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

const brotliTestAsset = "assets/app-Abc12345.js"

// Node zlib q8 text mode compressed wire fixture for brotliTestSource. The
// build-side test decodes its emitted sidecars with the standard decoder.
var brotliTestSource = []byte(strings.Repeat("console.log('rokuban');\n", 200))
var brotliTestWire = []byte{27, 191, 18, 0, 196, 109, 236, 77, 93, 206, 95, 167, 81, 36, 4, 101, 33, 2, 29, 150, 85, 247, 9, 211, 26, 23, 113, 238, 207, 216, 97, 22, 83, 0, 48}

func brotliTestDist() fstest.MapFS {
	return fstest.MapFS{
		"index.html":                             {Data: bytes.Repeat([]byte("<p>Rokuban</p>\n"), 200)},
		brotliTestAsset:                          {Data: brotliTestSource},
		".brotli/" + brotliTestAsset + ".br":     {Data: brotliTestWire},
		"assets/site-Abc12345.css":               {Data: brotliTestSource},
		".brotli/assets/site-Abc12345.css.br":    {Data: brotliTestWire},
		"assets/missing-Abc12345.js":             {Data: brotliTestSource},
		"assets/plain.js":                        {Data: brotliTestSource},
		".brotli/assets/plain.js.br":             {Data: brotliTestWire},
		"assets/small-Abc12345.css":              {Data: []byte("main {}")},
		".brotli/assets/small-Abc12345.css.br":   {Data: []byte{1}},
		"assets/map-Abc12345.json":               {Data: brotliTestSource},
		".brotli/assets/map-Abc12345.json.br":    {Data: brotliTestWire},
		"assets/oversize-Abc12345.js":            {Data: brotliTestSource},
		".brotli/assets/oversize-Abc12345.js.br": {Data: brotliTestSource},
		"assets/orphan-Abc12345.js":              {Data: brotliTestSource},
		".brotli/assets/orphan-Abc12345-copy.br": {Data: brotliTestWire},
		".brotli/internal-note":                  {Data: []byte("internal sidecar metadata")},
	}
}

func TestSPABrotliNegotiation(t *testing.T) {
	server := compressionServer(t, RouterConfig{DistFS: brotliTestDist()})
	client := compressionClient(t)
	for _, tt := range []struct {
		name, acceptEncoding, wantEncoding string
	}{
		{"browser", "gzip, deflate, br, zstd", "br"},
		{"br only", "br", "br"},
		{"mixed case with weights", " GZIP;q=0.7 , Br; Q = 0.800 ", "br"},
		{"gzip preferred", "br;q=0.8, gzip;q=1", "gzip"},
		{"br refused", "br;q=0, gzip", "gzip"},
		{"duplicate cannot override refusal", "br, BR;q=0, gzip", "gzip"},
		{"invalid quality", "br;q=xyz, gzip", "gzip"},
		{"too precise", "br;q=0.1234, gzip;q=0.1", "gzip"},
		{"explicit identity preferred", "br;q=0.8, identity", ""},
		{"explicit identity lower", "br;q=0.8, identity;q=0.6", "br"},
		{"wildcard alone stays unchanged", "*", ""},
		{"wildcard does not override explicit refusal", "*, br;q=0, gzip", "gzip"},
		{"explicit br despite wildcard refusal", "*;q=0, br", "br"},
		{"identity only", "identity", ""},
		{"empty", "", ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			resp, body := compressionFetch(t, client, server.URL+"/"+brotliTestAsset,
				map[string]string{"Accept-Encoding": tt.acceptEncoding})
			assertValue(t, resp.Header.Get("Content-Encoding"), tt.wantEncoding)
			assertValue(t, resp.Header.Get("Cache-Control"), "public, max-age=31536000, immutable")
			assertVaryAcceptEncoding(t, resp.Header)
			assertValue(t, resp.Header.Get("ETag"), "")
			assertValue(t, resp.Header.Get("Last-Modified"), "")
			switch tt.wantEncoding {
			case "br":
				assertValue(t, resp.Header.Get("Accept-Ranges"), "")
				assertValue(t, resp.Header.Get("Content-Length"), strconv.Itoa(len(brotliTestWire)))
				if !bytes.Equal(body, brotliTestWire) {
					t.Fatal("wire body differs from embedded sidecar")
				}
			case "gzip":
				if !bytes.Equal(testGunzip(t, body), brotliTestSource) {
					t.Fatal("decoded gzip differs from original asset")
				}
			default:
				if !bytes.Equal(body, brotliTestSource) {
					t.Fatal("identity response differs from original asset")
				}
			}
		})
	}

	t.Run("field lines are combined for Brotli preferences", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, server.URL+"/"+brotliTestAsset, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Add("Accept-Encoding", "gzip;q=0.2")
		req.Header.Add("Accept-Encoding", "br;q=0.8")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		assertValue(t, resp.Header.Get("Content-Encoding"), "br")
		assertVaryAcceptEncoding(t, resp.Header)
	})

	t.Run("original MIME for JS and CSS", func(t *testing.T) {
		for _, asset := range []string{brotliTestAsset, "assets/site-Abc12345.css"} {
			a, _ := compressionFetch(t, client, server.URL+"/"+asset,
				map[string]string{"Accept-Encoding": "identity"})
			b, _ := compressionFetch(t, client, server.URL+"/"+asset,
				map[string]string{"Accept-Encoding": "br"})
			assertValue(t, b.Header.Get("Content-Encoding"), "br")
			assertValue(t, b.Header.Get("Content-Type"), a.Header.Get("Content-Type"))
		}
	})
}

func TestSPABrotliLegacyAndConditionalResponses(t *testing.T) {
	server := compressionServer(t, RouterConfig{DistFS: brotliTestDist()})
	client := compressionClient(t)
	url := server.URL + "/" + brotliTestAsset
	t.Run("HEAD keeps legacy identity headers", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodHead, url, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Accept-Encoding", "br, gzip")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		assertValue(t, resp.Header.Get("Content-Encoding"), "")
		assertValue(t, resp.Header.Get("Content-Length"), strconv.Itoa(len(brotliTestSource)))
		assertValue(t, resp.Header.Get("Accept-Ranges"), "bytes")
		assertVaryAcceptEncoding(t, resp.Header)
	})
	t.Run("range with br accepted stays identity", func(t *testing.T) {
		resp, body := compressionFetch(t, client, url,
			map[string]string{"Accept-Encoding": "br, gzip", "Range": "bytes=2-5"})
		if resp.StatusCode != http.StatusPartialContent {
			t.Fatalf("status = %d, want 206", resp.StatusCode)
		}
		assertValue(t, resp.Header.Get("Content-Encoding"), "")
		assertValue(t, resp.Header.Get("Content-Range"), "bytes 2-5/"+strconv.Itoa(len(brotliTestSource)))
		assertValue(t, string(body), string(brotliTestSource[2:6]))
		assertVaryAcceptEncoding(t, resp.Header)
	})
	t.Run("unmatched If-Range uses legacy full reply", func(t *testing.T) {
		resp, body := compressionFetch(t, client, url,
			map[string]string{"Accept-Encoding": "br, gzip", "Range": "bytes=2-5", "If-Range": `"other-variant"`})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
		assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
		if !bytes.Equal(testGunzip(t, body), brotliTestSource) {
			t.Fatal("decoded fallback differs from original asset")
		}
	})
	for _, tt := range []struct {
		name, header, value string
		status              int
	}{
		{"not modified by wildcard", "If-None-Match", "*", http.StatusNotModified},
		{"match precondition false", "If-Match", `"other-variant"`, http.StatusPreconditionFailed},
		{"unknown etag not shared", "If-None-Match", `"other-variant"`, http.StatusOK},
		{"exists for If-Match", "If-Match", "*", http.StatusOK},
		{"no date validator in embed", "If-Modified-Since", "Thu, 01 Jan 2037 00:00:00 GMT", http.StatusOK},
	} {
		t.Run(tt.name, func(t *testing.T) {
			resp, body := compressionFetch(t, client, url,
				map[string]string{"Accept-Encoding": "br, gzip", tt.header: tt.value})
			if resp.StatusCode != tt.status {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tt.status)
			}
			assertVaryAcceptEncoding(t, resp.Header)
			assertValue(t, resp.Header.Get("ETag"), "")
			if tt.status == http.StatusOK {
				assertValue(t, resp.Header.Get("Content-Encoding"), "br")
				assertValue(t, resp.Header.Get("Content-Length"), strconv.Itoa(len(brotliTestWire)))
				if !bytes.Equal(body, brotliTestWire) {
					t.Fatal("body differs from embedded sidecar")
				}
				return
			}
			assertValue(t, resp.Header.Get("Content-Encoding"), "")
			if resp.ContentLength > 0 || len(body) != 0 {
				t.Fatalf("bodyless status had Content-Length %d and body %d", resp.ContentLength, len(body))
			}
		})
	}
}

func TestSPABrotliUsesOnlyPrivateHashedSidecars(t *testing.T) {
	dist := brotliTestDist()
	// Sidecar alone does not establish existence of a public asset.
	dist[".brotli/assets/nofile-Abc12345.js.br"] = &fstest.MapFile{Data: brotliTestWire}
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)
	for _, path := range []string{
		"/.brotli",
		"/.brotli/",
		"/.brotli/" + brotliTestAsset + ".br",
		"/.brotli/internal-note",
		"/%2Ebrotli/" + brotliTestAsset + ".br",
		"/assets/../.brotli/" + brotliTestAsset + ".br/",
		"//.brotli///" + brotliTestAsset + ".br",
		"/" + brotliTestAsset + ".br",
	} {
		resp, body := compressionFetch(t, client, server.URL+path, map[string]string{"Accept-Encoding": "br"})
		if resp.StatusCode != http.StatusNotFound || bytes.Equal(body, brotliTestWire) {
			t.Errorf("%s: status %d with body %q, want 404", path, resp.StatusCode, body)
		}
	}
	for _, path := range []string{
		"/", "/programs", "/assets/missing-Abc12345.js", "/assets/plain.js", "/assets/map-Abc12345.json",
		"/assets/oversize-Abc12345.js", "/assets/orphan-Abc12345.js", "/assets/nofile-Abc12345.js",
	} {
		resp, _ := compressionFetch(t, client, server.URL+path, map[string]string{"Accept-Encoding": "gzip, br"})
		assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
		assertVaryAcceptEncoding(t, resp.Header)
	}
	resp, body := compressionFetch(t, client, server.URL+"/assets/small-Abc12345.css",
		map[string]string{"Accept-Encoding": "gzip, br"})
	assertValue(t, resp.Header.Get("Content-Encoding"), "")
	assertValue(t, string(body), "main {}")
}
