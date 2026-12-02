package streamer

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
)

// fakeMirakc は StreamService の呼び出しを記録し、用意した body か error を返す。
type fakeMirakc struct {
	mu       sync.Mutex
	body     io.ReadCloser
	err      error
	gotID    int64
	gotPrio  int
	gotCtx   context.Context
	callsNum int
}

func (f *fakeMirakc) StreamService(ctx context.Context, serviceID int64, priority int) (io.ReadCloser, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gotID, f.gotPrio, f.gotCtx = serviceID, priority, ctx
	f.callsNum++
	return f.body, f.err
}

func (f *fakeMirakc) calls() (int64, int, context.Context) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.gotID, f.gotPrio, f.gotCtx
}

// closeRecorder は Close が呼ばれたことを記録する。
type closeRecorder struct {
	io.Reader
	closed chan struct{}
	once   sync.Once
}

func (c *closeRecorder) Close() error {
	c.once.Do(func() { close(c.closed) })
	return nil
}

// blockingBody は最初の chunk を返したあと、ctx が切れるまで Read でブロックする
// （2 秒で諦める）。
// 視聴者が切断して ctx が切れたら Read がエラーを返す（mirakc の接続が落ちる形）。
type blockingBody struct {
	ctx    context.Context
	first  []byte
	sent   bool
	closed chan struct{}
	once   sync.Once
}

func (b *blockingBody) Read(p []byte) (int, error) {
	if !b.sent {
		b.sent = true
		return copy(p, b.first), nil
	}
	// 上限を置くのは、ctx が切れない（切断が伝わらない）変異でもテストを
	// ハングさせず、アサーションで落とすため。
	select {
	case <-b.ctx.Done():
		return 0, b.ctx.Err()
	case <-time.After(2 * time.Second):
		return 0, errors.New("blockingBody: ctx was not cancelled")
	}
}

func (b *blockingBody) Close() error {
	b.once.Do(func() { close(b.closed) })
	return nil
}

// newLiveTestServer は site "default" の LiveStreamer を chi に載せた httptest サーバーを返す。
func newLiveTestServer(t *testing.T, client mirakcLiveClient, cfg LiveConfig) *httptest.Server {
	t.Helper()
	r := chi.NewRouter()
	newLive(client, "default", cfg).Mount(r)
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return srv
}

const liveStreamPath = "/api/sites/default/networks/1/services/2/live/stream"

func TestLiveStream_RelaysMirakcBytesAsUnsizedTS(t *testing.T) {
	payload := []byte("\x47\x40\x00\x10 rokuban relay payload")
	closed := make(chan struct{})
	fake := &fakeMirakc{body: &closeRecorder{Reader: bytes.NewReader(payload), closed: closed}}
	srv := newLiveTestServer(t, fake, LiveConfig{Enabled: true, TunerPriority: 1})

	resp, err := http.Get(srv.URL + liveStreamPath)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}

	if resp.StatusCode != http.StatusOK {
		t.Errorf("status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Type"); got != "video/MP2T" {
		t.Errorf("Content-Type = %q, want %q", got, "video/MP2T")
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want %q", got, "no-store")
	}
	if got := resp.Header.Get("Content-Length"); got != "" {
		t.Errorf("Content-Length = %q, want none (chunked)", got)
	}
	if !bytes.Equal(body, payload) {
		t.Errorf("body = %q, want the bytes mirakc returned %q", body, payload)
	}
}

func TestLiveStream_IgnoresRangeHeader(t *testing.T) {
	payload := []byte("0123456789")
	fake := &fakeMirakc{body: io.NopCloser(bytes.NewReader(payload))}
	srv := newLiveTestServer(t, fake, LiveConfig{Enabled: true, TunerPriority: 1})

	req, err := http.NewRequest(http.MethodGet, srv.URL+liveStreamPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Range", "bytes=0-")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Errorf("status = %d, want 200 for a Range request", resp.StatusCode)
	}
	if !bytes.Equal(body, payload) {
		t.Errorf("body = %q, want the full stream %q", body, payload)
	}
}

func TestLiveStream_PassesServiceIDAndPriority(t *testing.T) {
	fake := &fakeMirakc{body: io.NopCloser(bytes.NewReader(nil))}
	srv := newLiveTestServer(t, fake, LiveConfig{Enabled: true, TunerPriority: 7})

	resp, err := http.Get(srv.URL + liveStreamPath)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	_ = resp.Body.Close()

	// networkId=1, serviceId=2 の合成 id は 1*100000+2。
	gotID, gotPrio, _ := fake.calls()
	if gotID != 100002 {
		t.Errorf("mirakc service id = %d, want 100002", gotID)
	}
	if gotPrio != 7 {
		t.Errorf("mirakc priority = %d, want 7 (live.tuner_priority)", gotPrio)
	}
}

// 視聴者が切断すると、mirakc へ渡した ctx が切れ、返された body が Close されて
// チューナーが解放される。
func TestLiveStream_ClientDisconnectReleasesMirakc(t *testing.T) {
	body := &blockingBody{first: []byte("first chunk"), closed: make(chan struct{})}
	fake := &fakeMirakc{}
	fake.body = body
	srv := newLiveTestServer(t, fakeWithCtxBody{fake: fake, body: body}, LiveConfig{Enabled: true, TunerPriority: 1})

	resp, err := http.Get(srv.URL + liveStreamPath)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	buf := make([]byte, len("first chunk"))
	if _, err := io.ReadFull(resp.Body, buf); err != nil {
		t.Fatalf("read first chunk: %v", err)
	}
	// 途中で切る（読み切らずに Close すると接続が閉じる）。
	_ = resp.Body.Close()

	select {
	case <-body.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("mirakc body was not closed after the client disconnected")
	}
	_, _, ctx := fake.calls()
	if ctx == nil || ctx.Err() == nil {
		t.Errorf("ctx passed to mirakc is not cancelled (ctx = %v)", ctx)
	}
}

// fakeWithCtxBody は StreamService の ctx を blockingBody に渡す。blockingBody は
// ctx が切れるまで Read でブロックするため、ctx を結び付ける必要がある。
type fakeWithCtxBody struct {
	fake *fakeMirakc
	body *blockingBody
}

func (f fakeWithCtxBody) StreamService(ctx context.Context, serviceID int64, priority int) (io.ReadCloser, error) {
	f.body.ctx = ctx
	return f.fake.StreamService(ctx, serviceID, priority)
}

func TestLiveStream_MirakcFailureIs503(t *testing.T) {
	fake := &fakeMirakc{err: errors.New("mirakc: no tuner available")}
	srv := newLiveTestServer(t, fake, LiveConfig{Enabled: true, TunerPriority: 1})

	resp, err := http.Get(srv.URL + liveStreamPath)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503", resp.StatusCode)
	}
}

func TestLiveStream_InvalidIDsKeepStatuses(t *testing.T) {
	srv := newLiveTestServer(t, &fakeMirakc{}, LiveConfig{Enabled: true, TunerPriority: 1})
	tests := []struct {
		name string
		path string
		want int
	}{
		{"unknown site", "/api/sites/osaka/networks/1/services/2/live/stream", http.StatusNotFound},
		{"leading zero network id", "/api/sites/default/networks/01/services/2/live/stream", http.StatusBadRequest},
		{"non-numeric service id", "/api/sites/default/networks/1/services/abc/live/stream", http.StatusBadRequest},
		{"network id above 16 bit", "/api/sites/default/networks/65536/services/2/live/stream", http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp, err := http.Get(srv.URL + tt.path)
			if err != nil {
				t.Fatalf("GET: %v", err)
			}
			defer func() { _ = resp.Body.Close() }()
			if resp.StatusCode != tt.want {
				t.Errorf("status = %d, want %d", resp.StatusCode, tt.want)
			}
		})
	}
}
