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

	"github.com/fetburner/rokuban/internal/mirakc"
)

// relayFakeMirakc は StreamService の振る舞いを差し替えられる偽 mirakc クライアント。
// 呼び出し引数（service id・priority・ctx）を記録する。
type relayFakeMirakc struct {
	open func(ctx context.Context) (io.ReadCloser, error)

	mu        sync.Mutex
	serviceID int64
	priority  int
	ctx       context.Context
}

func (f *relayFakeMirakc) StreamService(ctx context.Context, serviceID int64, priority int) (io.ReadCloser, error) {
	f.mu.Lock()
	f.serviceID, f.priority, f.ctx = serviceID, priority, ctx
	f.mu.Unlock()
	return f.open(ctx)
}

func (f *relayFakeMirakc) calls() (int64, int, context.Context) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.serviceID, f.priority, f.ctx
}

// relayPayload は 188 バイト単位の TS らしい中身（各パケットの先頭が 0x47）。
func relayPayload(packets int) []byte {
	b := make([]byte, 0, 188*packets)
	for range packets {
		b = append(b, bytes188Packet()...)
	}
	return b
}

// streamURL は networkId=1, serviceId=2 の中継 URL を返す。
func streamURL(base string) string {
	return base + "/api/sites/" + testLiveSite + "/networks/1/services/2/live/stream"
}

// ctxBlockingBody は最初の塊を返した後、ctx が切れるまで Read でブロックする。
// release はテストの後始末で閉じる。ctx を無視する壊れた実装でも、ハンドラを
// 止めて httptest の Close がハングしないようにするため。
type ctxBlockingBody struct {
	ctx     context.Context
	first   []byte
	closed  chan struct{}
	release <-chan struct{}
	once    sync.Once
	sent    bool
}

func (b *ctxBlockingBody) Read(p []byte) (int, error) {
	if !b.sent {
		b.sent = true
		return copy(p, b.first), nil
	}
	select {
	case <-b.ctx.Done():
		return 0, b.ctx.Err()
	case <-b.release:
		return 0, io.EOF
	}
}

func (b *ctxBlockingBody) Close() error {
	b.once.Do(func() { close(b.closed) })
	return nil
}

// 1 リクエスト = mirakc への 1 ストリーム。mirakc の body をそのまま返し、
// 応答ヘッダは video/MP2T・no-store・X-Accel-Buffering: no で、Content-Length は付けない。
// /stream は variant の `/{name}` と同じ階層にある。Segment に吸われると 404 になるので、
// この検査が、Stream に届くことも固定する。
func TestLiveStream_RelaysBytesWithHeaders(t *testing.T) {
	t.Parallel()
	payload := relayPayload(8)
	fake := &relayFakeMirakc{open: func(context.Context) (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(payload)), nil
	}}
	_, srv := newTestLiveStreamerWithClient(t, fake, LiveConfig{Enabled: true, TunerPriority: 1})

	resp, body := get(t, streamURL(srv.URL), nil)
	if resp.StatusCode != http.StatusOK {
		t.Errorf("status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Type"); got != "video/MP2T" {
		t.Errorf("Content-Type = %q, want video/MP2T", got)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if got := resp.Header.Get("X-Accel-Buffering"); got != "no" {
		t.Errorf("X-Accel-Buffering = %q, want no", got)
	}
	if got := resp.Header.Get("Content-Length"); got != "" {
		t.Errorf("Content-Length = %q, want none (the stream has no length)", got)
	}
	if !bytes.Equal(body, payload) {
		t.Errorf("body differs from the bytes mirakc returned (got %d bytes, want %d)", len(body), len(payload))
	}
}

// 伸び続けるストリームに範囲は無いので、Range を付けても 200 で先頭から返す。
func TestLiveStream_IgnoresRangeHeader(t *testing.T) {
	t.Parallel()
	payload := relayPayload(2)
	fake := &relayFakeMirakc{open: func(context.Context) (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(payload)), nil
	}}
	_, srv := newTestLiveStreamerWithClient(t, fake, LiveConfig{Enabled: true, TunerPriority: 1})

	resp, body := get(t, streamURL(srv.URL), map[string]string{"Range": "bytes=188-"})
	if resp.StatusCode != http.StatusOK {
		t.Errorf("status = %d, want 200 for a Range request", resp.StatusCode)
	}
	if !bytes.Equal(body, payload) {
		t.Errorf("body length = %d, want the full stream (%d bytes) from the start", len(body), len(payload))
	}
}

// mirakc には合成 service id（networkId*100000+serviceId）と live.tuner_priority を渡す。
func TestLiveStream_PassesComposedServiceIDAndPriority(t *testing.T) {
	t.Parallel()
	fake := &relayFakeMirakc{open: func(context.Context) (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(nil)), nil
	}}
	_, srv := newTestLiveStreamerWithClient(t, fake, LiveConfig{Enabled: true, TunerPriority: 7})

	resp, _ := get(t, streamURL(srv.URL), nil)
	_ = resp.Body.Close()

	gotID, gotPrio, _ := fake.calls()
	if gotID != 100002 {
		t.Errorf("mirakc service id = %d, want 100002", gotID)
	}
	if gotPrio != 7 {
		t.Errorf("mirakc priority = %d, want 7 (live.tuner_priority)", gotPrio)
	}
}

// 書き込みのたびに flush する。mirakc がストリームを閉じる前に、最初の塊が視聴者に
// 届く（flush が無いと応答が溜まり、このテストは時間切れで落ちる）。
func TestLiveStream_FlushesEachChunk(t *testing.T) {
	t.Parallel()
	pr, pw := io.Pipe()
	// defer（テスト関数の終了時）で閉じる。t.Cleanup では srv.Close より後に走り、
	// 閉じるまで Read でブロックしているハンドラを待って止まる。
	defer func() { _ = pw.Close() }()
	fake := &relayFakeMirakc{open: func(context.Context) (io.ReadCloser, error) { return pr, nil }}
	_, srv := newTestLiveStreamerWithClient(t, fake, LiveConfig{Enabled: true, TunerPriority: 1})

	first := relayPayload(1)
	// http.Get は応答ヘッダを待つので、読み手は goroutine で動かす。flush が無いと
	// ヘッダも塊も届かず、Get と ReadFull が返らないまま時間切れで落ちる。
	// 失敗時に読み手の接続を閉じ、ハンドラを止めて httptest の Close がハングしないようにする。
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	got := make(chan error, 1)
	go func() {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, streamURL(srv.URL), nil)
		if err != nil {
			got <- err
			return
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			got <- err
			return
		}
		defer func() { _ = resp.Body.Close() }()
		_, err = io.ReadFull(resp.Body, make([]byte, len(first)))
		got <- err
	}()
	go func() { _, _ = pw.Write(first) }()
	select {
	case err := <-got:
		if err != nil {
			t.Fatalf("read first chunk: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("first chunk did not reach the viewer while the stream was open (no flush)")
	}
}

// 視聴者が切断すると、mirakc へ渡した ctx が切れ、返された body が Close されて
// チューナーが解放される。
func TestLiveStream_ClientDisconnectReleasesMirakc(t *testing.T) {
	t.Parallel()
	closed := make(chan struct{})
	release := make(chan struct{})
	fake := &relayFakeMirakc{open: func(ctx context.Context) (io.ReadCloser, error) {
		return &ctxBlockingBody{ctx: ctx, first: relayPayload(1), closed: closed, release: release}, nil
	}}
	_, srv := newTestLiveStreamerWithClient(t, fake, LiveConfig{Enabled: true, TunerPriority: 1})
	// Cleanup は LIFO。srv.Close（登録済み）より先に走らせ、ハンドラを解放する。
	t.Cleanup(func() { close(release) })

	resp, err := http.Get(streamURL(srv.URL))
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	if _, err := io.ReadFull(resp.Body, make([]byte, 188)); err != nil {
		t.Fatalf("read first packet: %v", err)
	}
	_ = resp.Body.Close()

	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("mirakc body was not closed after the viewer disconnected")
	}
	_, _, ctx := fake.calls()
	if ctx == nil || ctx.Err() == nil {
		t.Errorf("ctx passed to mirakc is not cancelled after the disconnect (ctx = %v)", ctx)
	}
}

// mirakc がストリームを開けなければ、原因（404・503・接続不可・任意のエラー）に
// よらず 503 を返す。mirakc の状態コードは漏らさない。
func TestLiveStream_MirakcFailureIs503(t *testing.T) {
	t.Parallel()
	notFound := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "no tuner", http.StatusNotFound)
	}))
	t.Cleanup(notFound.Close)
	unavailable := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "no tuner", http.StatusServiceUnavailable)
	}))
	t.Cleanup(unavailable.Close)
	refused := httptest.NewServer(http.NotFoundHandler())
	refusedURL := refused.URL
	refused.Close()

	tests := []struct {
		name   string
		client mirakcLiveClient
	}{
		{"scripted error", &relayFakeMirakc{open: func(context.Context) (io.ReadCloser, error) {
			return nil, errors.New("mirakc: no tuner available")
		}}},
		{"mirakc 404", mirakc.NewClient(notFound.URL, nil)},
		{"mirakc 503", mirakc.NewClient(unavailable.URL, nil)},
		{"mirakc unreachable", mirakc.NewClient(refusedURL, nil)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, srv := newTestLiveStreamerWithClient(t, tt.client, LiveConfig{Enabled: true, TunerPriority: 1})
			resp, _ := get(t, streamURL(srv.URL), nil)
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Errorf("status = %d, want 503", resp.StatusCode)
			}
		})
	}
}

// 停止（shutdown）で進行中の中継が切れ、mirakc の body が閉じる。切れないと
// http.Server.Shutdown が中継の終わりを待ち、停止の猶予を使い切る。
func TestLiveStream_ShutdownEndsRelay(t *testing.T) {
	t.Parallel()
	closed := make(chan struct{})
	release := make(chan struct{})
	fake := &relayFakeMirakc{open: func(ctx context.Context) (io.ReadCloser, error) {
		return &ctxBlockingBody{ctx: ctx, first: relayPayload(1), closed: closed, release: release}, nil
	}}
	ls, srv := newTestLiveStreamerWithClient(t, fake, LiveConfig{Enabled: true, TunerPriority: 1})
	// Cleanup は LIFO。srv.Close より先に走らせ、ハンドラを解放する。
	t.Cleanup(func() { close(release) })

	resp, err := http.Get(streamURL(srv.URL))
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if _, err := io.ReadFull(resp.Body, make([]byte, 188)); err != nil {
		t.Fatalf("read first packet: %v", err)
	}

	ls.shutdown()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("mirakc body was not closed after shutdown; the relay would hold http.Server.Shutdown")
	}
	// 視聴者側の応答も終わる（EOF かエラー）。
	done := make(chan struct{})
	go func() {
		_, _ = io.ReadAll(resp.Body)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("viewer response did not end after shutdown")
	}
}
