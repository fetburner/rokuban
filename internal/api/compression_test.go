package api

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/go-chi/chi/v5"
)

func TestSelectContentEncoding(t *testing.T) {
	tests := []struct {
		name   string
		values []string
		want   string
	}{
		{name: "absent requests identity only", want: "identity"},
		{name: "empty field requests identity", values: []string{""}, want: "identity"},
		{name: "highest q wins", values: []string{"br;q=0.4, gzip;q=0.8, identity;q=0.2"}, want: "gzip"},
		{name: "identity refusal and wildcard", values: []string{"identity;q=0, *;q=0.5"}, want: "br"},
		{name: "explicit identity overrides wildcard zero", values: []string{"*;q=0, identity;q=0.4, gzip;q=0.8"}, want: "gzip"},
		{name: "all representations refused", values: []string{"*;q=0"}},
		{name: "invalid q is rejected", values: []string{"gzip;q=1.1, identity;q=0"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			header := make(http.Header)
			for _, value := range tt.values {
				header.Add("Accept-Encoding", value)
			}
			got, ok := selectContentEncoding(header, []string{"br", "gzip", "identity"})
			if ok != (tt.want != "") || got != tt.want {
				t.Fatalf("selectContentEncoding() = (%q, %t), want (%q, %t)", got, ok, tt.want, tt.want != "")
			}
		})
	}
}

func TestAbsentAcceptEncodingGetsIdentity(t *testing.T) {
	profiles := make([]LiveProfileSummary, 20)
	for i := range profiles {
		profiles[i].Name = fmt.Sprintf("profile-%02d-%s", i, strings.Repeat("x", 100))
	}
	server := compressionServer(t, RouterConfig{LiveProfiles: profiles, DistFS: newCompressionDistFS(t)})
	client := compressionClient(t)
	get := func(url string) *http.Response {
		t.Helper()
		request, err := http.NewRequest(http.MethodGet, url, nil)
		if err != nil {
			t.Fatal(err)
		}
		// Accept-Encoding は付けない（curl と同じ素のリクエスト）。
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		return response
	}
	for _, url := range []string{server.URL + "/assets/app-Abc12345.js", server.URL + "/api/live-profiles"} {
		identity := compressionRequest(t, client, url, http.MethodGet, "identity")
		identityBody, err := io.ReadAll(identity.Body)
		_ = identity.Body.Close()
		if err != nil {
			t.Fatal(err)
		}

		resp := get(url)
		body, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if got := resp.Header.Get("Content-Encoding"); got != "" {
			t.Fatalf("%s without Accept-Encoding: Content-Encoding = %q, want identity", url, got)
		}
		if !bytes.Equal(body, identityBody) {
			t.Fatalf("%s without Accept-Encoding: body differs from identity response", url)
		}
	}
}

func TestSelectContentEncodingCombinesHeaderLines(t *testing.T) {
	header := make(http.Header)
	header.Add("Accept-Encoding", "br;q=0.4")
	header.Add("Accept-Encoding", "gzip;q=0.8, identity;q=0.2")
	got, ok := selectContentEncoding(header, []string{"br", "gzip", "identity"})
	if !ok || got != "gzip" {
		t.Fatalf("selectContentEncoding() = (%q, %t), want gzip", got, ok)
	}
}

func TestSPACompressionAndHTTPSemantics(t *testing.T) {
	content := []byte(strings.Repeat("console.log('rokuban');\n", 200))
	gzipContent := testGzip(t, content)
	brContent := []byte("brotli variant bytes")
	index := []byte(strings.Repeat("<html>rokuban</html>", 100))
	modified := time.Date(2026, time.December, 1, 10, 30, 0, 0, time.UTC)
	dist := fstest.MapFS{
		"index.html":                {Data: index},
		"index.html.gz":             {Data: testGzip(t, index)},
		"assets/app-Abc12345.js":    {Data: content, ModTime: modified},
		"assets/app-Abc12345.js.br": {Data: brContent, ModTime: modified},
		"assets/app-Abc12345.js.gz": {Data: gzipContent, ModTime: modified},
		"assets/unhashed.js":        {Data: content},
		"assets/unhashed.js.gz":     {Data: gzipContent},
		"favicon.svg":               {Data: []byte("<svg/>")},
	}
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)
	assetURL := server.URL + "/assets/app-Abc12345.js"

	t.Run("gzip is selected by quality and expands to source", func(t *testing.T) {
		resp := compressionRequest(t, client, assetURL, http.MethodGet, "br;q=0.4, gzip;q=0.8, identity;q=0.2")
		defer func() { _ = resp.Body.Close() }()
		assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
		assertVaryAcceptEncoding(t, resp.Header)
		assertValue(t, resp.Header.Get("Cache-Control"), "public, max-age=31536000, immutable")
		if resp.ContentLength != int64(len(gzipContent)) {
			t.Fatalf("Content-Length = %d, want %d", resp.ContentLength, len(gzipContent))
		}
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(testGunzip(t, body), content) {
			t.Fatal("decoded gzip response differs from identity asset")
		}
	})

	t.Run("br is selected by quality", func(t *testing.T) {
		resp := compressionRequest(t, client, assetURL, http.MethodGet, "br;q=0.9, gzip;q=0.8, identity;q=0.1")
		defer func() { _ = resp.Body.Close() }()
		assertValue(t, resp.Header.Get("Content-Encoding"), "br")
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(body, brContent) {
			t.Fatalf("response = %q, want selected Brotli sidecar %q", body, brContent)
		}
	})

	t.Run("identity is served when compressed encodings are refused", func(t *testing.T) {
		resp := compressionRequest(t, client, assetURL, http.MethodGet, "br;q=0, gzip;q=0, identity;q=1")
		defer func() { _ = resp.Body.Close() }()
		if got := resp.Header.Get("Content-Encoding"); got != "" {
			t.Fatalf("Content-Encoding = %q, want identity", got)
		}
		assertVaryAcceptEncoding(t, resp.Header)
		body, err := io.ReadAll(resp.Body)
		if err != nil || !bytes.Equal(body, content) {
			t.Fatalf("identity response differs from source: %v", err)
		}
	})

	t.Run("no acceptable coding returns 406", func(t *testing.T) {
		resp := compressionRequest(t, client, assetURL, http.MethodGet, "*;q=0")
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusNotAcceptable {
			t.Fatalf("status = %d, want 406", resp.StatusCode)
		}
		assertVaryAcceptEncoding(t, resp.Header)
	})

	t.Run("HEAD has selected length and no body", func(t *testing.T) {
		resp := compressionRequest(t, client, assetURL, http.MethodHead, "gzip")
		defer func() { _ = resp.Body.Close() }()
		assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
		if resp.ContentLength != int64(len(gzipContent)) {
			t.Fatalf("Content-Length = %d, want %d", resp.ContentLength, len(gzipContent))
		}
		body, err := io.ReadAll(resp.Body)
		if err != nil || len(body) != 0 {
			t.Fatalf("HEAD body = %q, err = %v, want empty", body, err)
		}
	})

	t.Run("conditional GET returns an empty 304 with Vary", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, assetURL, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		req.Header.Set("If-Modified-Since", modified.Format(http.TimeFormat))
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusNotModified {
			t.Fatalf("status = %d, want 304", resp.StatusCode)
		}
		assertVaryAcceptEncoding(t, resp.Header)
		assertValue(t, resp.Header.Get("Cache-Control"), "public, max-age=31536000, immutable")
		body, err := io.ReadAll(resp.Body)
		if err != nil || len(body) != 0 {
			t.Fatalf("304 body = %q, err = %v, want empty", body, err)
		}
	})

	t.Run("Range stays on identity bytes", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodGet, assetURL, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		req.Header.Set("Range", "bytes=0-4")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusPartialContent {
			t.Fatalf("status = %d, want 206", resp.StatusCode)
		}
		if got := resp.Header.Get("Content-Encoding"); got != "" {
			t.Fatalf("Content-Encoding = %q, want identity", got)
		}
		body, err := io.ReadAll(resp.Body)
		if err != nil || !bytes.Equal(body, content[:5]) {
			t.Fatalf("Range response = %q, err = %v", body, err)
		}
	})

	t.Run("SPA fallback compresses HTML and keeps no-cache", func(t *testing.T) {
		resp := compressionRequest(t, client, server.URL+"/some/client/route", http.MethodGet, "gzip")
		defer func() { _ = resp.Body.Close() }()
		assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
		assertValue(t, resp.Header.Get("Cache-Control"), "no-cache")
	})

	t.Run("unhashed assets under assets are no-cache", func(t *testing.T) {
		resp := compressionRequest(t, client, server.URL+"/assets/unhashed.js", http.MethodGet, "gzip")
		defer func() { _ = resp.Body.Close() }()
		assertValue(t, resp.Header.Get("Cache-Control"), "no-cache")
		body, err := io.ReadAll(resp.Body)
		if err != nil || !bytes.Equal(testGunzip(t, body), content) {
			t.Fatalf("unhashed asset body differs from source: %v", err)
		}
	})

	t.Run("compression sidecars are not public paths", func(t *testing.T) {
		resp := compressionRequest(t, client, assetURL+".gz", http.MethodGet, "gzip")
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("status = %d, want 404 for a sidecar URL", resp.StatusCode)
		}
	})
}

func TestJSONCompressionNegotiatesGeneratedResponses(t *testing.T) {
	profiles := make([]LiveProfileSummary, 20)
	for i := range profiles {
		profiles[i].Name = fmt.Sprintf("profile-%02d-%s", i, strings.Repeat("x", 100))
	}
	server := compressionServer(t, RouterConfig{LiveProfiles: profiles})
	client := compressionClient(t)
	url := server.URL + "/api/live-profiles"
	identity := compressionRequest(t, client, url, http.MethodGet, "identity")
	defer func() { _ = identity.Body.Close() }()
	identityBody, err := io.ReadAll(identity.Body)
	if err != nil {
		t.Fatal(err)
	}
	assertVaryAcceptEncoding(t, identity.Header)

	compressed := compressionRequest(t, client, url, http.MethodGet, "gzip")
	defer func() { _ = compressed.Body.Close() }()
	if compressed.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", compressed.StatusCode)
	}
	assertValue(t, compressed.Header.Get("Content-Encoding"), "gzip")
	assertVaryAcceptEncoding(t, compressed.Header)
	compressedBody, err := io.ReadAll(compressed.Body)
	if err != nil {
		t.Fatal(err)
	}
	if compressed.ContentLength != int64(len(compressedBody)) {
		t.Fatalf("Content-Length = %d, want %d", compressed.ContentLength, len(compressedBody))
	}
	if !bytes.Equal(testGunzip(t, compressedBody), identityBody) {
		t.Fatal("decoded API JSON differs from the identity response")
	}
}

func TestJSONCompressionSmallBodyLengthAndNotAcceptable(t *testing.T) {
	server := compressionServer(t, RouterConfig{})
	client := compressionClient(t)
	url := server.URL + "/api/live-profiles"
	identity := compressionRequest(t, client, url, http.MethodGet, "gzip")
	defer func() { _ = identity.Body.Close() }()
	if got := identity.Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("small JSON Content-Encoding = %q, want identity below the threshold", got)
	}
	identityBody, err := io.ReadAll(identity.Body)
	if err != nil || string(identityBody) != "[]\n" {
		t.Fatalf("small identity JSON = %q, err = %v, want []", identityBody, err)
	}
	assertVaryAcceptEncoding(t, identity.Header)

	resp := compressionRequest(t, client, url, http.MethodGet, "gzip;q=1, identity;q=0.5")
	defer func() { _ = resp.Body.Close() }()
	assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.ContentLength != int64(len(body)) {
		t.Fatalf("Content-Length = %d, want %d", resp.ContentLength, len(body))
	}
	if got := string(testGunzip(t, body)); got != "[]\n" {
		t.Fatalf("decoded JSON = %q, want []", got)
	}

	refused := compressionRequest(t, client, url, http.MethodGet, "gzip;q=0, identity;q=0")
	defer func() { _ = refused.Body.Close() }()
	if refused.StatusCode != http.StatusNotAcceptable {
		t.Fatalf("status = %d, want 406", refused.StatusCode)
	}
}

func TestJSONCompressionRangeNegotiatesIdentity(t *testing.T) {
	profiles := make([]LiveProfileSummary, 20)
	for i := range profiles {
		profiles[i].Name = fmt.Sprintf("profile-%02d-%s", i, strings.Repeat("x", 100))
	}
	server := compressionServer(t, RouterConfig{LiveProfiles: profiles})
	client := compressionClient(t)
	url := server.URL + "/api/live-profiles"

	identityRequest, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	identityRequest.Header.Set("Accept-Encoding", "gzip, identity;q=0.5")
	identityRequest.Header.Set("Range", "bytes=0-4")
	identity, err := client.Do(identityRequest)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = identity.Body.Close() }()
	if identity.StatusCode != http.StatusOK || identity.Header.Get("Content-Encoding") != "" {
		t.Fatalf("Range response = %d/%q, want 200/identity", identity.StatusCode, identity.Header.Get("Content-Encoding"))
	}
	assertVaryAcceptEncoding(t, identity.Header)

	refusedRequest, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	refusedRequest.Header.Set("Accept-Encoding", "gzip, identity;q=0")
	refusedRequest.Header.Set("Range", "bytes=0-4")
	refused, err := client.Do(refusedRequest)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = refused.Body.Close() }()
	if refused.StatusCode != http.StatusNotAcceptable {
		t.Fatalf("Range with identity refused status = %d, want 406", refused.StatusCode)
	}
	assertVaryAcceptEncoding(t, refused.Header)
}

func TestJSONCompressionLeavesSSEAndMediaRangeAlone(t *testing.T) {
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

	mediaRequest, _ := http.NewRequest(http.MethodGet, server.URL+"/api/media", nil)
	mediaRequest.Header.Set("Accept-Encoding", "gzip")
	mediaRequest.Header.Set("Range", "bytes=2-5")
	mediaResponse, err := client.Do(mediaRequest)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mediaResponse.Body.Close() }()
	if mediaResponse.StatusCode != http.StatusPartialContent || mediaResponse.Header.Get("Content-Encoding") != "" {
		t.Fatalf("media status/encoding = %d/%q, want 206/identity", mediaResponse.StatusCode, mediaResponse.Header.Get("Content-Encoding"))
	}
	body, err := io.ReadAll(mediaResponse.Body)
	if err != nil || string(body) != "2345" {
		t.Fatalf("media Range body = %q, err = %v", body, err)
	}
}

func TestJSONCompressionPanicStaysRecoverable(t *testing.T) {
	handler := recoverPanic(jsonCompression(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"partial":`)
		panic("test panic")
	})))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/test", nil))
	if response.Code != http.StatusInternalServerError || !strings.Contains(response.Body.String(), "internal server error") {
		t.Fatalf("recovery response = %d %q, want JSON 500", response.Code, response.Body.String())
	}
}

func newCompressionDistFS(t *testing.T) fstest.MapFS {
	t.Helper()
	content := []byte(strings.Repeat("console.log('rokuban');\n", 200))
	return fstest.MapFS{
		"index.html":                {Data: []byte("<html>rokuban</html>")},
		"assets/app-Abc12345.js":    {Data: content, ModTime: time.Date(2026, time.December, 1, 10, 30, 0, 0, time.UTC)},
		"assets/app-Abc12345.js.gz": {Data: testGzip(t, content)},
	}
}

func compressionServer(t *testing.T, cfg RouterConfig) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(NewRouter(cfg))
	t.Cleanup(server.Close)
	return server
}

func compressionClient(t *testing.T) *http.Client {
	t.Helper()
	transport := &http.Transport{DisableCompression: true}
	t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport}
}

func compressionRequest(t *testing.T, client *http.Client, url, method, acceptEncoding string) *http.Response {
	t.Helper()
	request, err := http.NewRequest(method, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Accept-Encoding", acceptEncoding)
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	return response
}

func testGzip(t *testing.T, content []byte) []byte {
	t.Helper()
	var encoded bytes.Buffer
	writer := gzip.NewWriter(&encoded)
	if _, err := writer.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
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

func TestSPAContentLengthOnGETAndHEAD(t *testing.T) {
	// 4 KiB を超えないと net/http が自分で長さを付けてしまうので、それより大きくする。
	// 内容は長さと本体の一致だけを見るので、gzip として正しい必要はない。
	sidecar := pseudoRandomBytes(5000)
	dist := fstest.MapFS{
		"assets/big-Abc12345.js":    {Data: []byte(strings.Repeat("console.log('rokuban');\n", 200))},
		"assets/big-Abc12345.js.gz": {Data: sidecar},
	}
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)
	url := server.URL + "/assets/big-Abc12345.js"

	t.Run("GET sends the selected representation length", func(t *testing.T) {
		resp := compressionRequest(t, client, url, http.MethodGet, "gzip")
		defer func() { _ = resp.Body.Close() }()
		assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
		if resp.ContentLength != int64(len(sidecar)) {
			t.Fatalf("Content-Length = %d, want %d", resp.ContentLength, len(sidecar))
		}
		if len(resp.TransferEncoding) != 0 {
			t.Fatalf("Transfer-Encoding = %v, want none", resp.TransferEncoding)
		}
		body, err := io.ReadAll(resp.Body)
		if err != nil || !bytes.Equal(body, sidecar) {
			t.Fatalf("GET body differs from the gzip sidecar: %v", err)
		}
	})

	t.Run("HEAD sends the selected representation length", func(t *testing.T) {
		resp := compressionRequest(t, client, url, http.MethodHead, "gzip")
		defer func() { _ = resp.Body.Close() }()
		if resp.ContentLength != int64(len(sidecar)) {
			t.Fatalf("Content-Length = %d, want %d", resp.ContentLength, len(sidecar))
		}
	})
}

// seeklessFS は Open の結果から Seek を隠す。io.ReadSeeker を実装しない fs.File の経路を通すため。
type seeklessFS struct{ fs.FS }

func (f seeklessFS) Open(name string) (fs.File, error) {
	file, err := f.FS.Open(name)
	if err != nil {
		return nil, err
	}
	return seeklessFile{file}, nil
}

type seeklessFile struct{ fs.File }

func TestSPAServesSeekableAndSeeklessFiles(t *testing.T) {
	content := []byte(strings.Repeat("console.log('rokuban');\n", 200))
	base := fstest.MapFS{"assets/app-Abc12345.js": {Data: content}}
	tests := []struct {
		name string
		dist fs.FS
	}{
		{name: "seekable file", dist: base},
		{name: "file without Seek", dist: seeklessFS{base}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server := compressionServer(t, RouterConfig{DistFS: tt.dist})
			client := compressionClient(t)
			url := server.URL + "/assets/app-Abc12345.js"

			full := compressionRequest(t, client, url, http.MethodGet, "identity")
			defer func() { _ = full.Body.Close() }()
			body, err := io.ReadAll(full.Body)
			if err != nil || !bytes.Equal(body, content) {
				t.Fatalf("full body differs from source: %v", err)
			}

			req, _ := http.NewRequest(http.MethodGet, url, nil)
			req.Header.Set("Accept-Encoding", "identity")
			req.Header.Set("Range", "bytes=2-5")
			ranged, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = ranged.Body.Close() }()
			if ranged.StatusCode != http.StatusPartialContent {
				t.Fatalf("status = %d, want 206", ranged.StatusCode)
			}
			rangeBody, err := io.ReadAll(ranged.Body)
			if err != nil || !bytes.Equal(rangeBody, content[2:6]) {
				t.Fatalf("Range body = %q, err = %v, want %q", rangeBody, err, content[2:6])
			}
		})
	}
}

// sidecarOpenFailsFS は Stat は通すが .gz の Open だけ失敗させる。
type sidecarOpenFailsFS struct{ fs.FS }

func (f sidecarOpenFailsFS) Stat(name string) (fs.FileInfo, error) { return fs.Stat(f.FS, name) }

func (f sidecarOpenFailsFS) Open(name string) (fs.File, error) {
	if strings.HasSuffix(name, ".gz") {
		return nil, fs.ErrPermission
	}
	return f.FS.Open(name)
}

func TestSPAFailedSidecarReadLeavesNoContentEncoding(t *testing.T) {
	dist := sidecarOpenFailsFS{fstest.MapFS{
		"assets/app-Abc12345.js":    {Data: []byte("console.log(1)")},
		"assets/app-Abc12345.js.gz": {Data: []byte("not read")},
	}}
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)

	resp := compressionRequest(t, client, server.URL+"/assets/app-Abc12345.js", http.MethodGet, "gzip")
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Encoding"); got != "" {
		t.Fatalf("Content-Encoding = %q on a failed read, want none", got)
	}
}

func TestSPAHashedAssetNotAcceptableIsNoStore(t *testing.T) {
	dist := fstest.MapFS{"assets/app-Abc12345.js": {Data: []byte("console.log(1)")}}
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)

	resp := compressionRequest(t, client, server.URL+"/assets/app-Abc12345.js", http.MethodGet, "*;q=0")
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusNotAcceptable {
		t.Fatalf("status = %d, want 406", resp.StatusCode)
	}
	assertValue(t, resp.Header.Get("Cache-Control"), "no-store")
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
			resp := compressionRequest(t, client, server.URL+"/"+tt.path, http.MethodGet, "identity")
			defer func() { _ = resp.Body.Close() }()
			assertValue(t, resp.Header.Get("Cache-Control"), tt.want)
		})
	}
}

func TestSPAZeroModTimeConditionalGETReturns200(t *testing.T) {
	// embed.FS は ModTime がゼロのため、If-Modified-Since を付けても再検証は常に 200 になる。
	// 本番の dist（go:embed）と同じ条件をテストで固定する。
	content := []byte(strings.Repeat("console.log('rokuban');\n", 200))
	dist := fstest.MapFS{
		"assets/app-Abc12345.js":    {Data: content},
		"assets/app-Abc12345.js.gz": {Data: testGzip(t, content)},
	}
	server := compressionServer(t, RouterConfig{DistFS: dist})
	client := compressionClient(t)
	req, _ := http.NewRequest(http.MethodGet, server.URL+"/assets/app-Abc12345.js", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set("If-Modified-Since", time.Date(2026, time.December, 1, 10, 30, 0, 0, time.UTC).Format(http.TimeFormat))
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (ModTime is zero)", resp.StatusCode)
	}
	assertVaryAcceptEncoding(t, resp.Header)
	assertValue(t, resp.Header.Get("Content-Encoding"), "gzip")
}

// pseudoRandomBytes は決定的な擬似乱数バイト列を返す（sha256 の連鎖）。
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
