package api

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/go-chi/chi/v5"
)

// largeLiveProfiles は JSON にすると圧縮の最小サイズを十分に超える一覧を返す。
func largeLiveProfiles() []LiveProfileSummary {
	profiles := make([]LiveProfileSummary, 20)
	for i := range profiles {
		profiles[i].Name = fmt.Sprintf("profile-%02d-%s", i, strings.Repeat("x", 100))
	}
	return profiles
}

func TestAbsentAcceptEncodingGetsIdentity(t *testing.T) {
	js := []byte(strings.Repeat("console.log('rokuban');\n", 200))
	dist := fstest.MapFS{"assets/app-Abc12345.js": {Data: js}}
	server := compressionServer(t, RouterConfig{LiveProfiles: largeLiveProfiles(), DistFS: dist})
	client := compressionClient(t)
	for _, path := range []string{"/assets/app-Abc12345.js", "/api/live-profiles"} {
		t.Run(path, func(t *testing.T) {
			// Accept-Encoding を付けない（--compressed なしの curl と同じ）。
			resp, body := compressionFetch(t, client, server.URL+path, nil)
			assertValue(t, resp.Header.Get("Content-Encoding"), "")
			_, identity := compressionFetch(t, client, server.URL+path, map[string]string{"Accept-Encoding": "identity"})
			if !bytes.Equal(body, identity) {
				t.Fatal("body without Accept-Encoding differs from the identity response")
			}
		})
	}
}

func TestJSONGzipNegotiation(t *testing.T) {
	server := compressionServer(t, RouterConfig{LiveProfiles: largeLiveProfiles()})
	client := compressionClient(t)
	url := server.URL + "/api/live-profiles"
	_, identity := compressionFetch(t, client, url, map[string]string{"Accept-Encoding": "identity"})
	if len(identity) <= minCompressionSize {
		t.Fatalf("fixture JSON is %d bytes, want more than %d", len(identity), minCompressionSize)
	}

	tests := []struct {
		name, acceptEncoding string
		wantGzip             bool
	}{
		{"gzip", "gzip", true},
		{"browser over HTTP", "gzip, deflate", true},
		{"browser over HTTPS", "gzip, deflate, br, zstd", true},
		{"gzip refused by q=0", "gzip;q=0, identity", false},
		{"identity only", "identity", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp, body := compressionFetch(t, client, url, map[string]string{"Accept-Encoding": tt.acceptEncoding})
			assertVaryAcceptEncoding(t, resp.Header)
			if !tt.wantGzip {
				assertValue(t, resp.Header.Get("Content-Encoding"), "")
				if !bytes.Equal(body, identity) {
					t.Fatal("identity body differs")
				}
				return
			}
			assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
			if !bytes.Equal(testGunzip(t, body), identity) {
				t.Fatal("decoded JSON differs from the identity response")
			}
		})
	}
}

func TestJSONBelowMinimumSizeStaysIdentity(t *testing.T) {
	server := compressionServer(t, RouterConfig{})
	client := compressionClient(t)
	resp, body := compressionFetch(t, client, server.URL+"/api/live-profiles", map[string]string{"Accept-Encoding": "gzip"})
	assertValue(t, resp.Header.Get("Content-Encoding"), "")
	assertValue(t, string(body), "[]\n")
}

func TestSPAGzip(t *testing.T) {
	js := []byte(strings.Repeat("console.log('rokuban');\n", 200))
	dist := fstest.MapFS{
		"index.html":             {Data: []byte("<html>rokuban</html>")},
		"assets/app-Abc12345.js": {Data: js},
		// 圧縮済みの形式は、大きくても対象の MIME タイプに入らない。
		"assets/blob-Abc12345.bin": {Data: pseudoRandomBytes(4000)},
	}
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)
	gzipHeader := map[string]string{"Accept-Encoding": "gzip, deflate"}

	t.Run("large JS is gzipped and keeps its cache header", func(t *testing.T) {
		resp, body := compressionFetch(t, client, server.URL+"/assets/app-Abc12345.js", gzipHeader)
		assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
		assertValue(t, resp.Header.Get("Cache-Control"), "public, max-age=31536000, immutable")
		assertValue(t, resp.Header.Get("Content-Type"), "text/javascript; charset=utf-8")
		assertVaryAcceptEncoding(t, resp.Header)
		if !bytes.Equal(testGunzip(t, body), js) {
			t.Fatal("decoded JS differs from the file")
		}
	})
	t.Run("Range gets an identity partial response", func(t *testing.T) {
		resp, body := compressionFetch(t, client, server.URL+"/assets/app-Abc12345.js",
			map[string]string{"Accept-Encoding": "gzip", "Range": "bytes=0-4"})
		if resp.StatusCode != http.StatusPartialContent {
			t.Fatalf("status = %d, want 206", resp.StatusCode)
		}
		assertValue(t, resp.Header.Get("Content-Encoding"), "")
		assertValue(t, string(body), string(js[:5]))
	})
	t.Run("small index.html stays identity", func(t *testing.T) {
		resp, body := compressionFetch(t, client, server.URL+"/", gzipHeader)
		assertValue(t, resp.Header.Get("Content-Encoding"), "")
		assertValue(t, string(body), "<html>rokuban</html>")
	})
	t.Run("other content types stay identity", func(t *testing.T) {
		resp, _ := compressionFetch(t, client, server.URL+"/assets/blob-Abc12345.bin", gzipHeader)
		assertValue(t, resp.Header.Get("Content-Encoding"), "")
	})
}

func TestSPACacheControlByAssetName(t *testing.T) {
	const immutable = "public, max-age=31536000, immutable"
	dist := fstest.MapFS{
		"assets/index-Ab1cDe23.js":                     {Data: []byte("a")},
		"assets/Inter-latin-400-normal-ab_c-d12.woff2": {Data: []byte("b")},
		"assets/logo-placeholder.svg":                  {Data: []byte("c")},
		"assets/unhashed.js":                           {Data: []byte("d")},
		"assets/foo-12345678.js.map":                   {Data: []byte("e")},
	}
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)
	tests := []struct {
		path, want string
	}{
		{"assets/index-Ab1cDe23.js", immutable},
		{"assets/Inter-latin-400-normal-ab_c-d12.woff2", immutable},
		{"assets/logo-placeholder.svg", "no-cache"},
		{"assets/unhashed.js", "no-cache"},
		{"assets/foo-12345678.js.map", "no-cache"},
	}
	for _, tt := range tests {
		t.Run(tt.path, func(t *testing.T) {
			resp, _ := compressionFetch(t, client, server.URL+"/"+tt.path, nil)
			assertValue(t, resp.Header.Get("Cache-Control"), tt.want)
		})
	}
}

func TestCompressionLeavesSSEAndMediaRangeAlone(t *testing.T) {
	media := []byte("0123456789")
	releaseEvents := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseEvents) }) }
	server := compressionServer(t, RouterConfig{Mounter: testMounter(func(r chi.Router) {
		r.Get("/api/events", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: ok\n\n")
			w.(http.Flusher).Flush()
			<-releaseEvents
		})
		r.Get("/api/media", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp2t")
			http.ServeContent(w, r, "media.ts", time.Time{}, bytes.NewReader(media))
		})
	})})
	t.Cleanup(release)
	client := compressionClient(t)

	eventRequest, _ := http.NewRequest(http.MethodGet, server.URL+"/api/events", nil)
	eventRequest.Header.Set("Accept-Encoding", "gzip")
	type result struct {
		response *http.Response
		err      error
	}
	done := make(chan result, 1)
	go func() {
		resp, err := client.Do(eventRequest)
		done <- result{resp, err}
	}()
	var events *http.Response
	select {
	case got := <-done:
		if got.err != nil {
			t.Fatal(got.err)
		}
		events = got.response
	case <-time.After(2 * time.Second):
		t.Fatal("SSE did not flush before the handler returned")
	}
	defer func() { _ = events.Body.Close() }()
	if got := events.Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("SSE Content-Encoding = %q, want identity", got)
	}
	line, err := bufio.NewReader(events.Body).ReadString('\n')
	if err != nil || line != "data: ok\n" {
		t.Fatalf("first SSE line = %q, err = %v", line, err)
	}
	release()

	resp, body := compressionFetch(t, client, server.URL+"/api/media",
		map[string]string{"Accept-Encoding": "gzip", "Range": "bytes=2-5"})
	if resp.StatusCode != http.StatusPartialContent || resp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("media status/encoding = %d/%q, want 206/identity", resp.StatusCode, resp.Header.Get("Content-Encoding"))
	}
	assertValue(t, string(body), "2345")
}

// 圧縮ミドルウェアの内側で panic しても、recoverPanic が従来どおり働く。
func TestCompressionPanicHandling(t *testing.T) {
	request := func() *http.Request {
		r := httptest.NewRequest(http.MethodGet, "/api/test", nil)
		r.Header.Set("Accept-Encoding", "gzip")
		return r
	}

	t.Run("before any write returns a JSON 500", func(t *testing.T) {
		handler := recoverPanic(compressJSON(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			panic("test panic")
		})))
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request())
		if response.Code != http.StatusInternalServerError || !strings.Contains(response.Body.String(), "internal server error") {
			t.Fatalf("recovery response = %d %q, want JSON 500", response.Code, response.Body.String())
		}
	})

	t.Run("after a partial body aborts the connection", func(t *testing.T) {
		handler := recoverPanic(compressJSON(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"partial":`)
			panic("test panic")
		})))
		var recovered any
		func() {
			defer func() { recovered = recover() }()
			handler.ServeHTTP(httptest.NewRecorder(), request())
		}()
		if err, ok := recovered.(error); !ok || !errors.Is(err, http.ErrAbortHandler) {
			t.Fatalf("recovered = %v, want http.ErrAbortHandler", recovered)
		}
	})
}

func compressionServer(t *testing.T, cfg RouterConfig) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(NewRouter(cfg))
	t.Cleanup(server.Close)
	return server
}

// compressionClient は Accept-Encoding を勝手に付けず、gzip 応答を自動で展開もしない。
func compressionClient(t *testing.T) *http.Client {
	t.Helper()
	transport := &http.Transport{DisableCompression: true}
	t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport}
}

// compressionFetch は header を付けて要求し、応答と本文を返す。
func compressionFetch(t *testing.T, client *http.Client, url string, header map[string]string) (*http.Response, []byte) {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, value := range header {
		request.Header.Set(name, value)
	}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response, body
}

func testGunzip(t *testing.T, content []byte) []byte {
	t.Helper()
	reader, err := gzip.NewReader(bytes.NewReader(content))
	if err != nil {
		t.Fatalf("opening gzip response: %v", err)
	}
	defer func() { _ = reader.Close() }()
	decoded, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("decoding gzip response: %v", err)
	}
	return decoded
}

func assertVaryAcceptEncoding(t *testing.T, header http.Header) {
	t.Helper()
	for _, line := range header.Values("Vary") {
		for _, token := range strings.Split(line, ",") {
			if strings.EqualFold(strings.TrimSpace(token), "Accept-Encoding") {
				return
			}
		}
	}
	t.Fatalf("Vary = %v, want token Accept-Encoding", header.Values("Vary"))
}

func assertValue(t *testing.T, got, want string) {
	t.Helper()
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// pseudoRandomBytes は決定的な擬似乱数バイト列を返す（sha256 の連鎖）。圧縮してもほとんど縮まない。
func pseudoRandomBytes(n int) []byte {
	out := make([]byte, 0, n+sha256.Size)
	seed := []byte("rokuban")
	for len(out) < n {
		sum := sha256.Sum256(seed)
		out = append(out, sum[:]...)
		seed = sum[:]
	}
	return out[:n]
}
