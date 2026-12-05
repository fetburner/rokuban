package streamer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/mirakc"
)

const testLiveSite = "default"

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

// uriRecorder は偽 mirakc が受け取った生の Request-URI（デコード前）を記録する。
// 「streamer が mirakc に何を送ったか」を測る観測点（issue #217）。
type uriRecorder struct {
	mu   sync.Mutex
	uris []string
}

func (u *uriRecorder) list() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return slices.Clone(u.uris)
}

// newRecordingMirakc は受け取った Request-URI を記録し、188 バイトの TS を 1 つ返して
// 閉じる偽 mirakc を立てる。
func newRecordingMirakc(t *testing.T) (*httptest.Server, *uriRecorder) {
	t.Helper()
	rec := &uriRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec.mu.Lock()
		rec.uris = append(rec.uris, r.RequestURI)
		rec.mu.Unlock()
		w.Header().Set("Content-Type", "video/MP2T")
		_, _ = w.Write(bytes188Packet())
	}))
	t.Cleanup(srv.Close)
	return srv, rec
}

// relayPayload は 188 バイト単位の TS らしい中身（各パケットの先頭が 0x47）。
func relayPayload(packets int) []byte {
	b := make([]byte, 0, 188*packets)
	for range packets {
		b = append(b, bytes188Packet()...)
	}
	return b
}

func bytes188Packet() []byte {
	b := make([]byte, 188)
	b[0] = 0x47
	return b
}

// newTestLiveStreamerWithClient は client を mirakc にした中継を httptest で立てる。
// 返す cancel は停止（ls.ctx の Done）と同じ経路で、進行中の中継を切る。
func newTestLiveStreamerWithClient(t *testing.T, client mirakcLiveClient, tunerPriority int) (*httptest.Server, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	ls := newLiveStreamer(ctx, client, testLiveSite, tunerPriority)
	r := chi.NewRouter()
	ls.Mount(r)
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	// Cleanup は LIFO。cancel は srv.Close より先に走り、中継の mirakc 接続を閉じる。
	t.Cleanup(cancel)
	return srv, cancel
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
func TestLiveStream_RelaysBytesWithHeaders(t *testing.T) {
	t.Parallel()
	payload := relayPayload(8)
	fake := &relayFakeMirakc{open: func(context.Context) (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(payload)), nil
	}}
	srv, _ := newTestLiveStreamerWithClient(t, fake, 1)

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
	srv, _ := newTestLiveStreamerWithClient(t, fake, 1)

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
	srv, _ := newTestLiveStreamerWithClient(t, fake, 7)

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
	srv, _ := newTestLiveStreamerWithClient(t, fake, 1)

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
	srv, _ := newTestLiveStreamerWithClient(t, fake, 1)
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
// よらず 503 を返す。mirakc の状態コードは漏らさず、本文は上流のものを出さない
// （枯渇と 404 を区別できなくしないため。プレーンテキスト。OpenAPI 対象外）。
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
			srv, _ := newTestLiveStreamerWithClient(t, tt.client, 1)
			resp, body := get(t, streamURL(srv.URL), nil)
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Errorf("status = %d, want 503", resp.StatusCode)
			}
			if got := strings.TrimSpace(string(body)); got != "live stream unavailable" {
				t.Errorf("body = %q, want %q", got, "live stream unavailable")
			}
		})
	}
}

// 停止（cancel = ls.ctx の Done）で進行中の中継が切れ、mirakc の body が閉じる。切れないと
// http.Server.Shutdown が中継の終わりを待ち、停止の猶予を使い切る。
func TestLiveStream_ShutdownEndsRelay(t *testing.T) {
	t.Parallel()
	closed := make(chan struct{})
	release := make(chan struct{})
	fake := &relayFakeMirakc{open: func(ctx context.Context) (io.ReadCloser, error) {
		return &ctxBlockingBody{ctx: ctx, first: relayPayload(1), closed: closed, release: release}, nil
	}}
	srv, cancel := newTestLiveStreamerWithClient(t, fake, 1)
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

	cancel()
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

// parseSIID の先頭ゼロ・符号・全角などを含む不正な id は 400 になり、mirakc には
// 1 件も要求が届かない。
// **これは「不明な id は mirakc が拒否する」という未測定の断言の置き換えである。**
// パスの値をそのまま mirakc へ渡す前提だと、「細工した値が mirakc の別エンドポイントへの
// 要求に化けないこと」を Rokuban 側で示す手段が無い。ここでは弾く側（400/404）を、
// TestLiveStream_MirakcPathIsComposedFromPathSegments が通す側（mirakc が実際に
// 受け取る Request-URI）を固定するので、mirakc の挙動に依存しない。
func TestLiveStream_RejectsHostileIDSegments(t *testing.T) {
	t.Parallel()
	mirakcSrv, rec := newRecordingMirakc(t)
	srv, _ := newTestLiveStreamerWithClient(t, mirakc.NewClient(mirakcSrv.URL, nil), 1)

	tests := []struct {
		name string
		path string
		want int
	}{
		// パス区切りの注入。%2F はデコードされずセグメントの一部として届くため、
		// 400 で止まる（デコードされて別階層に化けるなら 404 になり、いずれに
		// せよ mirakc には届かない）。
		{"encoded path traversal", "/api/sites/default/networks/0/services/1%2F..%2Ftuners/live/stream", http.StatusBadRequest},
		// クエリの注入（`?decode=0` を service id 側にねじ込む）。
		{"encoded query injection", "/api/sites/default/networks/0/services/1%3Fdecode%3D0/live/stream", http.StatusBadRequest},
		{"non numeric", "/api/sites/default/networks/0/services/abc/live/stream", http.StatusBadRequest},
		// 空セグメントは chi のルートに一致してしまう（実測: 404 ではなく
		// ハンドラまで届く）ので、空文字を弾くのは parseSIID 側の責務になる。
		{"empty service id", "/api/sites/default/networks/0/services//live/stream", http.StatusBadRequest},
		{"negative", "/api/sites/default/networks/0/services/-1/live/stream", http.StatusBadRequest},
		{"signed plus", "/api/sites/default/networks/0/services/+1/live/stream", http.StatusBadRequest},
		{"hex", "/api/sites/default/networks/0/services/0x400/live/stream", http.StatusBadRequest},
		// SI の service_id は 16 bit。65536 以上は合成 id の桁を侵食するので弾く。
		{"beyond 16 bit", "/api/sites/default/networks/0/services/65536/live/stream", http.StatusBadRequest},
		{"overflow", "/api/sites/default/networks/0/services/99999999999999999999/live/stream", http.StatusBadRequest},
		{"fullwidth digits", "/api/sites/default/networks/0/services/１０２４/live/stream", http.StatusBadRequest},
		// 先頭ゼロは「同じチャンネルの別名 URL」になるので、正準形だけ受ける。
		{"leading zero service id", "/api/sites/default/networks/0/services/01024/live/stream", http.StatusBadRequest},
		{"leading zero network id", "/api/sites/default/networks/00/services/1024/live/stream", http.StatusBadRequest},
		{"network id non numeric", "/api/sites/default/networks/abc/services/1024/live/stream", http.StatusBadRequest},
		{"network id beyond 16 bit", "/api/sites/default/networks/65536/services/1024/live/stream", http.StatusBadRequest},
		// 生の '/' は階層が変わるのでルート自体に一致しない。
		{"literal extra segment", "/api/sites/default/networks/0/services/1/stream/live/stream", http.StatusNotFound},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp, err := http.Get(srv.URL + tt.path)
			if err != nil {
				t.Fatalf("GET %s: %v", tt.path, err)
			}
			defer func() { _ = resp.Body.Close() }()
			if resp.StatusCode != tt.want {
				t.Errorf("GET %s status = %d, want %d", tt.path, resp.StatusCode, tt.want)
			}
		})
	}

	if got := rec.list(); len(got) != 0 {
		t.Errorf("mirakc received %d request(s) %v, want none", len(got), got)
	}
}

// 通る側: mirakc が実際に受け取る Request-URI は、パスの SI 値から合成した
// 整数 1 つだけで組み立てられている（issue #217 / #208）。
//
// パスに載るのは SI の (networkId, serviceId) で、Mirakurun 合成 id
// （networkId*100_000 + serviceId）への変換は streamer が programid.ServiceID で行う。
// フロントが合成していた形（issue #208）だと、この変換規則が Go と TypeScript に
// 二重化し、URL の id 空間が一覧 API と食い違ったままになる。
func TestLiveStream_MirakcPathIsComposedFromPathSegments(t *testing.T) {
	t.Parallel()
	mirakcSrv, rec := newRecordingMirakc(t)
	srv, _ := newTestLiveStreamerWithClient(t, mirakc.NewClient(mirakcSrv.URL, nil), 1)

	// 実機の BS（network_id=4, service_id=101）ではなく、network_id が 0 でない
	// ことがはっきり効く値を使う（0 だと合成の有無を区別できない）。
	resp, err := http.Get(fmt.Sprintf("%s/api/sites/%s/networks/31920/services/53248/live/stream", srv.URL, testLiveSite))
	if err != nil {
		t.Fatalf("GET stream: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	got := rec.list()
	want := []string{"/api/services/3192053248/stream?decode=1"}
	if !slices.Equal(got, want) {
		t.Errorf("mirakc request URIs = %v, want %v", got, want)
	}
}

// site がこのプロセスの束縛サイトと一致しない要求は 404（DB を引かずパスだけで判定する）。
func TestLiveStream_SiteMismatchIs404(t *testing.T) {
	t.Parallel()
	mirakcSrv, rec := newRecordingMirakc(t)
	srv, _ := newTestLiveStreamerWithClient(t, mirakc.NewClient(mirakcSrv.URL, nil), 1)

	resp, err := http.Get(fmt.Sprintf("%s/api/sites/other-site/networks/0/services/1/live/stream", srv.URL))
	if err != nil {
		t.Fatalf("GET stream: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d, want 404", resp.StatusCode)
	}
	if got := rec.list(); len(got) != 0 {
		t.Errorf("mirakc requests = %v, want none", got)
	}
}

// TestLiveMount_DisabledDoesNotFallBackToSPA は、ライブを mount しないルーターと
// mount したルーターの両方で、旧 HLS のパスや無効時のパスが HTML 200 にならないことを
// 実際の合成（api.NewRouter + SPA フォールバック）で確かめる（issue #209）。
//
// 無効時は cmd/rokuban が LiveStreamer を mount しないので、どの URL も登録されない。
// ここではその 404 が「無効だから」であって「綴りが違うから」ではないことを、同じ
// パスが mount 時には 404 にならないことで示す。
func TestLiveMount_DisabledDoesNotFallBackToSPA(t *testing.T) {
	t.Parallel()
	distFS := fstest.MapFS{"index.html": {Data: []byte("<html>app</html>")}}
	const base = "/api/sites/" + testLiveSite + "/networks/31920/services/53248/live"

	assertNotHTMLNotFound := func(t *testing.T, router http.Handler, method, path string) {
		t.Helper()
		srv := httptest.NewServer(router)
		defer srv.Close()
		req, err := http.NewRequestWithContext(context.Background(), method, srv.URL+path, nil)
		if err != nil {
			t.Fatalf("building %s %s: %v", method, path, err)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("%s %s = %d, want %d", method, path, resp.StatusCode, http.StatusNotFound)
		}
		if ct := resp.Header.Get("Content-Type"); strings.Contains(ct, "text/html") {
			t.Errorf("%s %s: Content-Type = %q, want non-HTML（SPA に落ちている）", method, path, ct)
		}
		if strings.Contains(string(body), "<html>") {
			t.Errorf("%s %s: body = %q, want non-HTML", method, path, body)
		}
	}

	// (a) ライブを mount しない: /stream も 404 で、SPA に落ちない。
	unmounted := api.NewRouter(api.RouterConfig{DistFS: distFS})
	assertNotHTMLNotFound(t, unmounted, http.MethodGet, base+"/stream")

	// (b) 中継を mount する: 同じ /stream は 404 にならない（ルートが存在する）。
	mirakcSrv, _ := newRecordingMirakc(t)
	ls := NewLive(t.Context(), mirakc.NewClient(mirakcSrv.URL, nil), testLiveSite, 1)
	mounted := api.NewRouter(api.RouterConfig{DistFS: distFS, Mounter: ls})
	srv := httptest.NewServer(mounted)
	defer srv.Close()
	resp, _ := get(t, srv.URL+base+"/stream", nil)
	if resp.StatusCode == http.StatusNotFound {
		t.Errorf("mounted: GET stream = 404, want the route to exist")
	}

	// (c) mount 済みでも、旧 HLS の URL（プレイリスト・セグメント・離脱ヒント）は 404 で、SPA に落ちない。
	for _, p := range []struct{ method, path string }{
		{http.MethodGet, base + "/playlist.m3u8"},
		{http.MethodGet, base + "/segments/segment_000.ts"},
		{http.MethodGet, base + "/playlist_0.m3u8"},
		{http.MethodPost, base + "/leave"},
	} {
		assertNotHTMLNotFound(t, mounted, p.method, p.path)
	}
}
