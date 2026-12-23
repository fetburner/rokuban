package notifier

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/notifier/pgsource"
	"github.com/fetburner/rokuban/internal/serverevent"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// defaultSite は単一サイト構成でのサイト名。定義は store.DefaultSite（唯一の出所）。
const defaultSite = store.DefaultSite

// sseTimeout は SSE イベントを待つ上限。
// 期限なしで読むと、通知を取りこぼしたときにパッケージ全体のタイムアウト
// （既定 10 分）までハングし、CI が「どのテストが原因か分からない失敗」になる。
const sseTimeout = 15 * time.Second

// readSSEMessage は次の SSE イベントの event 名と data を期限付きで返す。
type sseMessage struct {
	name string
	data string
}

func readSSEMessage(t *testing.T, r *bufio.Reader) sseMessage {
	t.Helper()
	type result struct {
		message sseMessage
		err     error
	}
	ch := make(chan result, 1)
	go func() {
		var message sseMessage
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				ch <- result{err: err}
				return
			}
			line = strings.TrimRight(line, "\r\n")
			if name, ok := strings.CutPrefix(line, "event: "); ok {
				message.name = name
			}
			if data, ok := strings.CutPrefix(line, "data: "); ok {
				message.data = data
			}
			if line == "" && message.name != "" {
				ch <- result{message: message}
				return
			}
		}
	}()
	select {
	case got := <-ch:
		if got.err != nil {
			t.Fatalf("reading SSE stream: %v", got.err)
		}
		return got.message
	case <-time.After(sseTimeout):
		t.Fatalf("timed out after %s waiting for an SSE event", sseTimeout)
		return sseMessage{}
	}
}

func readSSEEvent(t *testing.T, r *bufio.Reader) string {
	t.Helper()
	return readSSEMessage(t, r).name
}

// openSSE は /api/events に接続し、retry 行を読み終えた状態の Reader を返す。
func openSSE(t *testing.T, url string) *bufio.Reader {
	t.Helper()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, url+"/api/events", nil)
	if err != nil {
		t.Fatalf("building request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /api/events: %v", err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/event-stream" {
		t.Errorf("Content-Type = %q, want text/event-stream", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache", cc)
	}
	// nginx のバッファリング抑止（docs/api.md のリバースプロキシ要件）
	if ab := resp.Header.Get("X-Accel-Buffering"); ab != "no" {
		t.Errorf("X-Accel-Buffering = %q, want no", ab)
	}
	return bufio.NewReader(resp.Body)
}

// waitForClients は hub にクライアントが n 個繋がるまで待つ。
// waitListening は hub の LISTEN 確立を待つ。
//
// waitForClients だけでは足りない。あれは SSE クライアントが hub に登録された
// ことしか保証せず、hub の Postgres LISTEN は別 goroutine で非同期に張られる。
// LISTEN 前に発行された NOTIFY はどこにも届かないので、通知を期待する前に
// 確立を待つ必要がある。
func waitListening(t *testing.T, hub *EventHub) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), sseTimeout)
	defer cancel()
	if err := hub.waitListening(ctx); err != nil {
		t.Fatalf("waiting for hub to LISTEN: %v", err)
	}
}

func waitForClients(t *testing.T, hub *EventHub, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if hub.clientCount() >= n {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("clients = %d, want %d", hub.clientCount(), n)
}

type sourceFunc func(context.Context, func(), chan<- string) error

func (f sourceFunc) Listen(ctx context.Context, ready func(), out chan<- string) error {
	return f(ctx, ready, out)
}

func TestEventHub_RunWaitsForSourceReady(t *testing.T) {
	hub := NewEventHub()
	entered := make(chan struct{})
	allowReady := make(chan struct{})
	src := sourceFunc(func(ctx context.Context, ready func(), _ chan<- string) error {
		close(entered)
		select {
		case <-allowReady:
		case <-ctx.Done():
			return ctx.Err()
		}
		ready()
		<-ctx.Done()
		return ctx.Err()
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- hub.Run(ctx, src) }()

	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("Source.Listen was not called")
	}
	waitCtx, waitCancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	err := hub.waitListening(waitCtx)
	waitCancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("waitListening before ready = %v, want deadline exceeded", err)
	}

	close(allowReady)
	readyCtx, readyCancel := context.WithTimeout(context.Background(), time.Second)
	defer readyCancel()
	if err := hub.waitListening(readyCtx); err != nil {
		t.Fatalf("waitListening after ready: %v", err)
	}

	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Errorf("Run error = %v, want context canceled", err)
	}
}

func TestEventHub_CoalesceWrapsSourceErrorOnce(t *testing.T) {
	hub := NewEventHub()
	boom := errors.New("boom")
	waitErr := make(chan error, 1)
	waitErr <- boom

	err := hub.coalesce(context.Background(), make(chan string), waitErr)
	if !errors.Is(err, boom) {
		t.Fatalf("errors.Is(err, boom) = false, err = %v", err)
	}
	if got, want := err.Error(), "source: boom"; got != want {
		t.Fatalf("err = %q, want %q", got, want)
	}
}

func TestEventHub_RunRetriesSourceAfterError(t *testing.T) {
	hub := NewEventHub()
	hub.retryInterval = time.Millisecond
	var attempts atomic.Int32
	calls := make(chan int32, 2)
	src := sourceFunc(func(ctx context.Context, ready func(), _ chan<- string) error {
		attempt := attempts.Add(1)
		calls <- attempt
		if attempt == 1 {
			return errors.New("temporary source error")
		}
		ready()
		<-ctx.Done()
		return ctx.Err()
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- hub.Run(ctx, src) }()
	for want := int32(1); want <= 2; want++ {
		select {
		case got := <-calls:
			if got != want {
				t.Fatalf("Listen call = %d, want %d", got, want)
			}
		case <-time.After(time.Second):
			t.Fatalf("Listen call %d did not happen", want)
		}
	}

	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Errorf("Run error = %v, want context canceled", err)
	}
}

func TestEventHub_RunDeliversSourcePayloadThroughCoalesce(t *testing.T) {
	hub := NewEventHub()
	sub, unsubscribe := hub.Subscribe()
	defer unsubscribe()
	src := sourceFunc(func(ctx context.Context, ready func(), out chan<- string) error {
		ready()
		select {
		case out <- "recordings":
		case <-ctx.Done():
			return ctx.Err()
		}
		<-ctx.Done()
		return ctx.Err()
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- hub.Run(ctx, src) }()
	select {
	case got := <-sub:
		if got != "recordings" {
			t.Fatalf("subscriber payload = %q, want recordings", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("source payload did not reach the subscriber")
	}

	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Errorf("Run error = %v, want context canceled", err)
	}
}

// runHub は hub の LISTEN ループを t の生存期間だけ回す。
func runHub(t *testing.T, hub *EventHub, pool *pgxpool.Pool) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = hub.Run(ctx, pgsource.New(pool))
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
}

// startNotifier は notifier 単体（EventHub だけを Mount したルーター）を起動する。
// notifier ロールが単独プロセスで動くケースに対応するテスト用ヘルパー。
func startNotifier(t *testing.T, pool *pgxpool.Pool) (*EventHub, *httptest.Server) {
	t.Helper()
	hub := NewEventHub()
	runHub(t, hub, pool)

	srv := httptest.NewServer(api.NewRouter(api.RouterConfig{Mounter: hub}))
	t.Cleanup(srv.Close)
	return hub, srv
}

// seedIngested は録画に原本 media_asset を付け、契約 CommitTSInspection で計測（PID 別 drop stats）を書く。
// 計測サイズは原本サイズと同じにする。stats が nil・空でもよい。
func seedIngested(t *testing.T, pool *pgxpool.Pool, recordingID, size int64, stats map[int32][4]int64) {
	t.Helper()
	dbtest.MediaAsset(t, pool, recordingID, func(fixtureParams *dbtest.MediaAssetParams) {
		fixtureParams.RelPath = "test/asset.m2ts"
		fixtureParams.SizeBytes = size
	})
	media := pgstoretest.Media(pool)
	source, err := media.GetActiveOriginalForInspection(t.Context(), recordingID)
	if err != nil {
		t.Fatalf("reading original for TS scan of recording %d: %v", recordingID, err)
	}
	statRows := make([]store.RecordingDropStat, 0, len(stats))
	for pid, s := range stats {
		statRows = append(statRows, store.RecordingDropStat{Pid: pid, Packets: s[0], Drops: s[1], Errors: s[2], Scrambled: s[3]})
	}
	written, err := media.CommitTSInspection(t.Context(), source, "ts", size, store.TSDetails{Stats: statRows})
	if err != nil || !written {
		t.Fatalf("CommitTSInspection for recording %d: written=%v err=%v", recordingID, written, err)
	}
}

// DB の変更がトリガー → NOTIFY → SSE でクライアントに届くこと。
func TestEvents_ReservationTriggersNotify(t *testing.T) {
	pool := testutil.SetupDB(t)
	hub, srv := startNotifier(t, pool)

	reader := openSSE(t, srv.URL)
	waitForClients(t, hub, 1)
	waitListening(t, hub)

	// 予約を作ると reservations トピックが届く。#27 で番組の事実のスナップショットが
	// program_snapshots に抽出され、reservations への FK が張られたため、
	// 予約行より先に program_snapshots を作る。
	dbtest.ProgramSnapshot(t, pool, 1, func(p *dbtest.ProgramSnapshotParams) {
		p.Site = defaultSite
		p.StartAt = time.Now().Add(time.Hour)
	})
	dbtest.ManualReservation(t, pool, 1, func(p *dbtest.ManualReservationParams) { p.Site = defaultSite })

	if got := readSSEEvent(t, reader); got != "reservations" {
		t.Errorf("event = %q, want reservations", got)
	}
}

// 録画と media_assets の変更はどちらも recordings トピックになること。
func TestEvents_RecordingAndMediaAssetTopics(t *testing.T) {
	pool := testutil.SetupDB(t)
	hub, srv := startNotifier(t, pool)

	reader := openSSE(t, srv.URL)
	waitForClients(t, hub, 1)
	waitListening(t, hub)

	recordingID := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "録画", time.Now().Truncate(time.Second), "recording", 1
	})
	if got := readSSEEvent(t, reader); got != "recordings" {
		t.Fatalf("event = %q, want recordings", got)
	}

	// media_assets の INSERT も recordings トピックに寄せている
	// （録画一覧のサイズ・ドロップ統計に現れるため）
	seedIngested(t, pool, recordingID, 1000, map[int32][4]int64{0x100: {100, 0, 0, 0}})
	if got := readSSEEvent(t, reader); got != "recordings" {
		t.Errorf("event = %q, want recordings", got)
	}
}

// 明示的な pg_notify（EPG 同期ジョブが使う経路）も届くこと。
func TestEvents_ExplicitNotify(t *testing.T) {
	pool := testutil.SetupDB(t)
	hub, srv := startNotifier(t, pool)

	reader := openSSE(t, srv.URL)
	waitForClients(t, hub, 1)
	waitListening(t, hub)

	if err := pgstoretest.EPG(pool).NotifyProgramsUpdated(context.Background()); err != nil {
		t.Fatalf("NotifyProgramsUpdated: %v", err)
	}
	if got := readSSEEvent(t, reader); got != "epg" {
		t.Errorf("event = %q, want epg", got)
	}
}

func TestEvents_EncodeProgressNotify(t *testing.T) {
	hub := NewEventHub()
	srv := httptest.NewServer(api.NewRouter(api.RouterConfig{Mounter: hub}))
	t.Cleanup(srv.Close)

	reader := openSSE(t, srv.URL)
	waitForClients(t, hub, 1)

	payload := `{"type":"encode-progress","recordingId":42,"profile":"mobile","progress":0.25}`
	hub.Publish(payload)
	got := readSSEMessage(t, reader)
	if got.name != "encode-progress" {
		t.Errorf("event = %q, want encode-progress", got.name)
	}
	if got.data != payload {
		t.Errorf("data = %q, want %q", got.data, payload)
	}
}

func TestEvents_EncodeProgressFromPostgres(t *testing.T) {
	pool := testutil.SetupDB(t)
	hub, srv := startNotifier(t, pool)

	reader := openSSE(t, srv.URL)
	waitForClients(t, hub, 1)
	waitListening(t, hub)

	// 期待値は JSON のリテラル。契約 ReportEncodeProgress が作る payload がこれと一致することを
	// SSE の data で確かめる。
	payload := `{"type":"encode-progress","recordingId":42,"profile":"mobile","progress":0.25}`
	if err := pgstoretest.Media(pool).ReportEncodeProgress(context.Background(), store.EncodeProgress{
		RecordingID: 42, Profile: "mobile", Progress: 0.25,
	}); err != nil {
		t.Fatalf("ReportEncodeProgress: %v", err)
	}
	got := readSSEMessage(t, reader)
	if got.name != "encode-progress" || got.data != payload {
		t.Fatalf("SSE = %+v, want encode-progress with %s", got, payload)
	}
}

// 複数クライアントに同じトピックが配られること。
func TestEvents_FanOut(t *testing.T) {
	pool := testutil.SetupDB(t)
	hub, srv := startNotifier(t, pool)

	r1 := openSSE(t, srv.URL)
	r2 := openSSE(t, srv.URL)
	waitForClients(t, hub, 2)
	waitListening(t, hub)

	if err := pgstoretest.EPG(pool).NotifyProgramsUpdated(context.Background()); err != nil {
		t.Fatalf("NotifyProgramsUpdated: %v", err)
	}
	if got := readSSEEvent(t, r1); got != "epg" {
		t.Errorf("client 1 event = %q, want epg", got)
	}
	if got := readSSEEvent(t, r2); got != "epg" {
		t.Errorf("client 2 event = %q, want epg", got)
	}
}

// notifier は複数レプリカで動いてもよい（シングルトンではない）。
//
// 2 つの独立した EventHub（別々の LISTEN コネクション、別々の SSE クライアント）
// が同じ NOTIFY を取りこぼさず、それぞれ自分の購読者に配ること。
// docs/data.md §3 の「各レプリカが自分で LISTEN するだけで Redis アダプタ等の
// 追加基盤は要らない」を確認する。
func TestNotifier_MultipleReplicasNotSingleton(t *testing.T) {
	pool := testutil.SetupDB(t)

	hub1, srv1 := startNotifier(t, pool)
	hub2, srv2 := startNotifier(t, pool)

	r1 := openSSE(t, srv1.URL)
	r2 := openSSE(t, srv2.URL)
	waitForClients(t, hub1, 1)
	waitForClients(t, hub2, 1)
	waitListening(t, hub1)
	waitListening(t, hub2)

	if err := pgstoretest.EPG(pool).NotifyProgramsUpdated(context.Background()); err != nil {
		t.Fatalf("NotifyProgramsUpdated: %v", err)
	}
	if got := readSSEEvent(t, r1); got != "epg" {
		t.Errorf("replica 1 event = %q, want epg", got)
	}
	if got := readSSEEvent(t, r2); got != "epg" {
		t.Errorf("replica 2 event = %q, want epg", got)
	}
}

// 同一トピックの連続通知が合流されること（トリガーは行単位で発火するため）。
// 以下の 3 テストは合流窓を手動で閉じる。実時間の窓は長くしても、送信の途中で
// テストが止まる可能性を排除できず、余分な通知の確認も遅くなる。窓を閉じる前と後は
// synctest.Wait で送信の処理と Publish の完了を待ってから調べる。
func TestEventHub_Coalesce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		hub := NewEventHub()
		flush := make(chan time.Time)
		hub.after = func(time.Duration) <-chan time.Time { return flush }
		sub, unsubscribe := hub.Subscribe()
		defer unsubscribe()

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		topics := make(chan string)
		waitErr := make(chan error, 1)
		done := make(chan struct{})
		go func() {
			defer close(done)
			_ = hub.coalesce(ctx, topics, waitErr)
		}()

		// 同じトピックを 5 回、別のトピックを 1 回、窓の中で送る
		for range 5 {
			topics <- "recordings"
		}
		topics <- "reservations"

		synctest.Wait()
		flush <- time.Now()
		synctest.Wait()

		got := map[string]int{}
		deadline := time.After(2 * time.Second)
		for len(got) < 2 {
			select {
			case topic := <-sub:
				got[topic]++
			case <-deadline:
				t.Fatalf("timed out; got %v", got)
			}
		}

		// 窓が閉じた後に余分な通知が来ないこと
		select {
		case topic := <-sub:
			t.Errorf("unexpected extra notification for %q (got %v)", topic, got)
		default:
		}

		if got["recordings"] != 1 || got["reservations"] != 1 {
			t.Errorf("coalesced counts = %v, want each exactly 1", got)
		}

		cancel()
		<-done
	})
}

func TestEventHub_CoalescesEncodeProgressByRecordingAndProfile(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		hub := NewEventHub()
		flush := make(chan time.Time)
		hub.after = func(time.Duration) <-chan time.Time { return flush }
		sub, unsubscribe := hub.Subscribe()
		defer unsubscribe()

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		topics := make(chan string)
		waitErr := make(chan error, 1)
		done := make(chan struct{})
		go func() {
			defer close(done)
			_ = hub.coalesce(ctx, topics, waitErr)
		}()

		first := `{"type":"encode-progress","recordingId":42,"profile":"mobile","progress":0.25}`
		latest := `{"type":"encode-progress","recordingId":42,"profile":"mobile","progress":0.75}`
		topics <- first
		topics <- latest
		synctest.Wait()
		flush <- time.Now()
		synctest.Wait()

		select {
		case got := <-sub:
			if got != latest {
				t.Errorf("progress = %q, want latest %q", got, latest)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for progress")
		}
		select {
		case extra := <-sub:
			t.Errorf("unexpected stale progress %q", extra)
		default:
		}

		cancel()
		<-done
	})
}

func TestEventHub_DoesNotMixEncodeProgressProfiles(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		hub := NewEventHub()
		flush := make(chan time.Time)
		hub.after = func(time.Duration) <-chan time.Time { return flush }
		sub, unsubscribe := hub.Subscribe()
		defer unsubscribe()

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		topics := make(chan string)
		waitErr := make(chan error, 1)
		done := make(chan struct{})
		go func() {
			defer close(done)
			_ = hub.coalesce(ctx, topics, waitErr)
		}()

		topics <- `{"type":"encode-progress","recordingId":42,"profile":"mobile","progress":0.25}`
		topics <- `{"type":"encode-progress","recordingId":42,"profile":"desktop","progress":0.5}`

		synctest.Wait()
		flush <- time.Now()
		synctest.Wait()

		profiles := map[string]bool{}
		for len(profiles) < 2 {
			select {
			case payload := <-sub:
				var event serverevent.EncodeProgressEvent
				if err := json.Unmarshal([]byte(payload), &event); err != nil {
					t.Fatal(err)
				}
				profiles[event.Profile] = true
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out; profiles = %v", profiles)
			}
		}
		if !profiles["mobile"] || !profiles["desktop"] {
			t.Fatalf("profiles = %v, want mobile and desktop", profiles)
		}

		cancel()
		<-done
	})
}

// バッファが埋まったクライアントがいても Publish が詰まらないこと。
func TestEventHub_PublishDoesNotBlockOnSlowClient(t *testing.T) {
	hub := NewEventHub()
	_, unsubscribe := hub.Subscribe()
	defer unsubscribe()

	done := make(chan struct{})
	go func() {
		defer close(done)
		// clientBuffer を超えて送る。読み手がいないので捨てられるだけで、
		// ブロックしてはいけない。
		for range clientBuffer * 3 {
			hub.Publish("recordings")
		}
	}()

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Publish blocked on a client whose buffer is full")
	}
}

// 購読解除後にチャネルが閉じられ、二重解除でも panic しないこと。
func TestEventHub_Unsubscribe(t *testing.T) {
	hub := NewEventHub()
	sub, unsubscribe := hub.Subscribe()

	if hub.clientCount() != 1 {
		t.Fatalf("clients = %d, want 1", hub.clientCount())
	}

	unsubscribe()
	if hub.clientCount() != 0 {
		t.Errorf("clients = %d, want 0", hub.clientCount())
	}
	if _, open := <-sub; open {
		t.Error("channel should be closed after unsubscribe")
	}

	unsubscribe() // 二重解除
	hub.Publish("recordings")
}
