package api

import (
	"bytes"
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/testutil"
)

const reservationCompactBenchmarkOutDir = "ROKUBAN_RESERVATION_COMPACT_OUT_DIR"

// reservationCompactBenchmarkRoute は測る経路。path の {window} は、予約全体を覆う容量の問い合わせ窓に置き換える。
type reservationCompactBenchmarkRoute struct {
	name string
	path string
}

var reservationCompactBenchmarkRoutes = []reservationCompactBenchmarkRoute{
	{name: "legacy", path: "/api/reservations"},
	{name: "compact_time", path: "/api/reservations/compact?grouping=time"},
	{name: "compact_series", path: "/api/reservations/compact?grouping=series"},
	// 予約画面は一覧のほかに、一覧の予約を覆う窓で容量超過を訊く。画面を開く合計を見るために測る。
	{name: "capacity_overages", path: "/api/capacity/overages?{window}"},
}

type reservationCompactBenchmarkSample struct {
	latency time.Duration
	bytes   int
	status  int
}

// TestReservationCompactBenchmark は GET /api/reservations と GET /api/reservations/compact（time・series）を、
// 更新あり・なし、並列 1・4・8 で測る（issue #2417）。ROKUBAN_RESERVATION_COMPACT_OUT_DIR を指定した
// ときだけ動く。指定先に次の 3 つを新規に作る。専用の DB（ROKUBAN_TEST_DATABASE_URL）を TRUNCATE する。
//
//   - http.csv: HTTP の全標本（phase, concurrency, route, sample, status, latency_ns, response_bytes）。
//   - explain.txt: legacy と without-series の SQL の EXPLAIN (ANALYZE, BUFFERS)。
//   - summary.txt: 経路ごとの p50 / p95 / p99 / 最大 / 50 ms 超の件数、Go の確保量、応答の大きさ
//     （展開後と gzip 後）、JSON 生成の時間。
//
// EXPLAIN の SQL は、ストアが実際に送った文を pgx.QueryTracer で捕まえて使う。
// 判定はしない。50 ms の合否は summary.txt の「50 ms 超」の件数が 0 かどうかで、中央値では判定しない。
// 計測の手順と条件は docs/data/reservation-list-benchmark.md。
func TestReservationCompactBenchmark(t *testing.T) {
	t.Parallel()
	outDir := os.Getenv(reservationCompactBenchmarkOutDir)
	if outDir == "" {
		t.Skip(reservationCompactBenchmarkOutDir + " not set")
	}
	create := func(name string) *os.File {
		file, err := os.OpenFile(filepath.Join(outDir, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			t.Fatalf("creating %s: %v", name, err)
		}
		t.Cleanup(func() { _ = file.Close() })
		return file
	}
	samplesFile, explainFile, summaryFile := create("http.csv"), create("explain.txt"), create("summary.txt")
	report := func(format string, args ...any) {
		line := fmt.Sprintf(format, args...)
		t.Log(line)
		_, _ = fmt.Fprintln(summaryFile, line)
	}

	pool := testutil.SetupDB(t)
	updateSite, updateProgram, window := seedReservationCompactBenchmark(t, pool, report)
	server := NewTestServer(t, pool)
	benchmark := reservationCompactBenchmark{
		pool: pool, baseURL: server.URL, client: server.Client(), window: window,
		updateSite: updateSite, updateProgram: updateProgram, report: report,
	}
	benchmark.client.Timeout = 10 * time.Second

	raw := csv.NewWriter(samplesFile)
	if err := raw.Write([]string{"phase", "concurrency", "route", "sample", "status", "latency_ns", "response_bytes"}); err != nil {
		t.Fatal(err)
	}
	routes := reservationCompactBenchmarkRoutes
	if only := os.Getenv("ROKUBAN_RESERVATION_COMPACT_ONLY"); only != "" {
		routes = slices.DeleteFunc(slices.Clone(routes), func(r reservationCompactBenchmarkRoute) bool {
			return !slices.Contains(strings.Split(only, ","), r.name)
		})
	}

	benchmark.explain(t, explainFile)
	benchmark.measureSizes(t, routes)
	for _, updating := range []bool{false, true} {
		for _, workers := range []int{1, 4, 8} {
			for _, route := range routes {
				phase := "steady"
				if updating {
					phase = "updating"
				}
				t.Run(fmt.Sprintf("%s/%d/%s", phase, workers, route.name), func(t *testing.T) {
					benchmark.measureHTTP(t, phase, workers, route, raw)
				})
			}
		}
	}
	raw.Flush()
	if err := raw.Error(); err != nil {
		t.Fatal(err)
	}
	benchmark.measureJSON(t)
}

type reservationCompactBenchmark struct {
	pool          *pgxpool.Pool
	baseURL       string
	client        *http.Client
	window        string
	updateSite    string
	updateProgram int64
	report        func(format string, args ...any)
}

// seedReservationCompactBenchmark は PR #2532 の計測と同じ条件（録画 73,000 件、予約 2,000 件、分類ルール 50 本、
// EPG 135,980 件）を作る。容量の判定が働くよう、GR チューナー 8 本と局の割り当てを足す（超過区間が出る）。
// 更新の対象にする予約と、予約全体を覆う容量の問い合わせ窓（クエリ文字列）を返す。
func seedReservationCompactBenchmark(t *testing.T, pool *pgxpool.Pool, report func(string, ...any)) (string, int64, string) {
	t.Helper()
	ctx := t.Context()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	seedReservationSeriesPoint(t, conn.Conn(), 2000, 134000, 50)
	if _, err := conn.Exec(ctx, `
UPDATE program_snapshots SET channel = CASE WHEN (program_id / 60) % 4 = 0 THEN (program_id % 12)::text
                                            ELSE (program_id % 6)::text END;
INSERT INTO tuner_sync (site, tuner_index, name, types, is_available, is_fault)
SELECT 'bench', i, format('gr%s', i), ARRAY['GR'], true, false FROM generate_series(0, 7) AS s(i);
ANALYZE program_snapshots;
`, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `
INSERT INTO recordings (
  source, site, network_id, service_id, event_id, service_name, channel_type, channel,
  title, program_start_at, program_duration_ms, status, genres
)
SELECT 'manual', 'bench', 32678, 5168, g+2000, 'benchmark', 'GR', '27',
       format('シリーズ%s 第%s回', lpad((g % 141)::text, 3, '0'), g),
       timestamptz '2020-01-01 00:00:00+00' + g*interval '1 minute', 1800000, 'finished', '[]'::jsonb
FROM generate_series(1,72999) g;
ANALYZE recordings;
`, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatal(err)
	}
	var records, bookings, rules, epg int
	var version string
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM recordings), (SELECT count(*) FROM reservations),
(SELECT count(*) FROM label_rules), (SELECT count(*) FROM epg_programs), current_setting('server_version')`).Scan(&records, &bookings, &rules, &epg, &version); err != nil {
		t.Fatal(err)
	}
	if records != 73000 || bookings != 2000 || rules != 50 || epg != 135980 {
		t.Fatalf("bad fixture: recordings=%d reservations=%d rules=%d epg=%d", records, bookings, rules, epg)
	}
	var updateSite string
	var updateProgram int64
	if err := pool.QueryRow(ctx, `SELECT site, program_id FROM program_snapshots ORDER BY site, program_id LIMIT 1`).Scan(&updateSite, &updateProgram); err != nil {
		t.Fatal(err)
	}
	var windowStart, windowEnd time.Time
	if err := pool.QueryRow(ctx, `SELECT min(start_at), max(start_at + duration_ms * interval '1 millisecond') FROM program_snapshots`).Scan(&windowStart, &windowEnd); err != nil {
		t.Fatal(err)
	}
	window := "start=" + windowStart.UTC().Format(time.RFC3339Nano) + "&end=" + windowEnd.UTC().Format(time.RFC3339Nano)
	report("条件: PostgreSQL %s, GOMAXPROCS=%d, 録画 %d 件, 予約 %d 件, 分類ルール %d 本, EPG %d 件", version, runtime.GOMAXPROCS(0), records, bookings, rules, epg)
	return updateSite, updateProgram, window
}

type reservationCompactBenchmarkResponse struct {
	code int
	body []byte
}

func (b reservationCompactBenchmark) url(route reservationCompactBenchmarkRoute) string {
	return b.baseURL + strings.ReplaceAll(route.path, "{window}", b.window)
}

// fetch は経路を取得する。gzip を明示しないので、Go のクライアントが展開した本文（展開後の大きさ）を返す。
func (b reservationCompactBenchmark) fetch(route reservationCompactBenchmarkRoute) (reservationCompactBenchmarkResponse, error) {
	res, err := b.client.Get(b.url(route))
	if err != nil {
		return reservationCompactBenchmarkResponse{}, err
	}
	defer func() { _ = res.Body.Close() }()
	body, err := io.ReadAll(res.Body)
	return reservationCompactBenchmarkResponse{code: res.StatusCode, body: body}, err
}

// measureSizes は応答の大きさを、展開後と gzip 後の両方で記録する。gzip 後は Accept-Encoding: gzip を
// 明示して読む（明示すると Go は展開せず、転送された本文の長さが取れる）。
func (b reservationCompactBenchmark) measureSizes(t *testing.T, routes []reservationCompactBenchmarkRoute) {
	t.Helper()
	for _, route := range routes {
		plain, err := b.fetch(route)
		if err != nil || plain.code != http.StatusOK {
			t.Fatalf("%s: status %d, err %v, body %.200s", route.name, plain.code, err, plain.body)
		}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, b.url(route), nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Accept-Encoding", "gzip")
		res, err := b.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		compressed, err := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		encoding := res.Header.Get("Content-Encoding")
		if encoding != "gzip" {
			b.report("応答の大きさ %s: 展開後 %d B, Content-Encoding=%q（gzip されなかった）", route.name, len(plain.body), encoding)
			continue
		}
		b.report("応答の大きさ %s: 展開後 %d B, gzip 後 %d B", route.name, len(plain.body), len(compressed))
	}
}

// sqlRecorder は pgx.QueryTracer として、接続が送った SQL を記録する。
type sqlRecorder struct {
	mu   sync.Mutex
	sqls []string
}

func (r *sqlRecorder) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sqls = append(r.sqls, data.SQL)
	return ctx
}

func (*sqlRecorder) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// explain は legacy（ListReservations）と without-series（ListReservationsWithoutSeries）のストアが
// 実際に送った SQL を pgx.QueryTracer で捕まえ、その SQL を EXPLAIN (ANALYZE, BUFFERS) する。
// 実行時間は 1 回ぶん。plan の形と読んだバッファを見るために置く。
func (b reservationCompactBenchmark) explain(t *testing.T, out io.Writer) {
	t.Helper()
	ctx := t.Context()
	recorder := &sqlRecorder{}
	cfg := b.pool.Config().Copy()
	cfg.ConnConfig.Tracer = recorder
	tracedPool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(tracedPool.Close)
	reservations := pgstore.NewReservations(tracedPool)
	for _, q := range []struct {
		label string
		run   func() error
	}{
		{"legacy: ListReservationsFull", func() error { _, err := reservations.ListReservations(ctx); return err }},
		{"compact time: ListReservationsFullWithoutSeries", func() error { _, err := reservations.ListReservationsWithoutSeries(ctx); return err }},
	} {
		recorder.mu.Lock()
		recorder.sqls = nil
		recorder.mu.Unlock()
		if err := q.run(); err != nil {
			t.Fatalf("%s: %v", q.label, err)
		}
		recorder.mu.Lock()
		sent := slices.Clone(recorder.sqls)
		recorder.mu.Unlock()
		if len(sent) != 1 {
			t.Fatalf("%s sent %d statements, want 1", q.label, len(sent))
		}
		text := sent[0]
		// 本番と同じく、同じ文を何度か温めてから測る。
		for range 3 {
			rows, err := b.pool.Query(ctx, text)
			if err != nil {
				t.Fatal(err)
			}
			rows.Close()
		}
		rows, err := b.pool.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS) "+text)
		if err != nil {
			t.Fatalf("EXPLAIN %s: %v", q.label, err)
		}
		_, _ = fmt.Fprintf(out, "== %s\n", q.label)
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				t.Fatal(err)
			}
			_, _ = fmt.Fprintln(out, line)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		_, _ = fmt.Fprintln(out)
	}
}

func (b reservationCompactBenchmark) measureHTTP(t *testing.T, phase string, workers int, route reservationCompactBenchmarkRoute, raw *csv.Writer) {
	ctx := t.Context()
	for range 8 {
		got, err := b.fetch(route)
		if err != nil {
			t.Fatal(err)
		}
		if got.code != http.StatusOK {
			t.Fatalf("warmup: %d %s", got.code, got.body)
		}
	}

	const count = 120
	samples := make([]reservationCompactBenchmarkSample, count)
	errs := make([]error, workers)
	updates := 0
	updateDone := make(chan error, 1)
	updateCtx, cancel := context.WithCancel(ctx)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	if phase == "updating" {
		go func() {
			ticker := time.NewTicker(250 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-updateCtx.Done():
					updateDone <- nil
					return
				case <-ticker.C:
					_, err := b.pool.Exec(ctx, `UPDATE program_snapshots SET start_at=start_at+interval '1 millisecond',
updated_at=clock_timestamp() WHERE site=$1 AND program_id=$2`, b.updateSite, b.updateProgram)
					if err != nil {
						updateDone <- err
						return
					}
					updates++
				}
			}
		}()
	}
	started := time.Now()
	var wg sync.WaitGroup
	for thread := range workers {
		wg.Go(func() {
			for sample := thread; sample < count; sample += workers {
				now := time.Now()
				response, err := b.fetch(route)
				samples[sample] = reservationCompactBenchmarkSample{latency: time.Since(now), bytes: len(response.body), status: response.code}
				if err != nil {
					errs[thread] = err
					return
				}
				if response.code != http.StatusOK {
					errs[thread] = fmt.Errorf("sample %d: %d %s", sample, response.code, response.body)
					return
				}
			}
		})
	}
	wg.Wait()
	duration := time.Since(started)
	cancel()
	if phase == "updating" {
		if err := <-updateDone; err != nil {
			t.Fatal(err)
		}
	}
	runtime.ReadMemStats(&after)
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	timings := make([]time.Duration, 0, count)
	over := 0
	for _, sample := range samples {
		timings = append(timings, sample.latency)
		if sample.latency > 50*time.Millisecond {
			over++
		}
	}
	slices.Sort(timings)
	pct := func(p float64) time.Duration { return timings[int(math.Ceil(float64(len(timings))*p))-1] }
	b.report("HTTP %s/%d並列/%s: n=%d p50=%s p95=%s p99=%s max=%s 50ms超=%d 更新=%d 所要=%s Go確保/標本=%d B, %d 回",
		phase, workers, route.name, len(timings), pct(.5), pct(.95), pct(.99), pct(1), over, updates, duration,
		(after.TotalAlloc-before.TotalAlloc)/count, (after.Mallocs-before.Mallocs)/count)
	for i, sample := range samples {
		if err := raw.Write([]string{phase, strconv.Itoa(workers), route.name, strconv.Itoa(i + 1), strconv.Itoa(sample.status),
			strconv.FormatInt(sample.latency.Nanoseconds(), 10), strconv.Itoa(sample.bytes)}); err != nil {
			t.Fatal(err)
		}
	}
}

// measureJSON はハンドラが返す応答の JSON 生成（Visit 呼び出し）だけを 50 回測る。DB の読み取りは含まない。
func (b reservationCompactBenchmark) measureJSON(t *testing.T) {
	t.Helper()
	ctx := t.Context()
	handler := &Server{reservationStore: pgstore.NewReservations(b.pool)}
	series, timeMode := ListReservationsCompactParamsGroupingSeries, ListReservationsCompactParamsGroupingTime
	cases := []struct {
		name  string
		visit func() (func(http.ResponseWriter) error, error)
	}{
		{"legacy", func() (func(http.ResponseWriter) error, error) {
			answer, err := handler.ListReservations(ctx, ListReservationsRequestObject{})
			if err != nil {
				return nil, err
			}
			return answer.VisitListReservationsResponse, nil
		}},
		{"compact_time", func() (func(http.ResponseWriter) error, error) {
			answer, err := handler.ListReservationsCompact(ctx, ListReservationsCompactRequestObject{Params: ListReservationsCompactParams{Grouping: &timeMode}})
			if err != nil {
				return nil, err
			}
			return answer.VisitListReservationsCompactResponse, nil
		}},
		{"compact_series", func() (func(http.ResponseWriter) error, error) {
			answer, err := handler.ListReservationsCompact(ctx, ListReservationsCompactRequestObject{Params: ListReservationsCompactParams{Grouping: &series}})
			if err != nil {
				return nil, err
			}
			return answer.VisitListReservationsCompactResponse, nil
		}},
	}
	for _, c := range cases {
		visit, err := c.visit()
		if err != nil {
			t.Fatal(err)
		}
		timings := make([]time.Duration, 50)
		for n := range timings {
			recorder := httptest.NewRecorder()
			recorder.Body = new(bytes.Buffer)
			start := time.Now()
			if err := visit(recorder); err != nil {
				t.Fatal(err)
			}
			timings[n] = time.Since(start)
		}
		slices.Sort(timings)
		b.report("JSON 生成のみ %s: n=%d p50=%s p95=%s p99=%s max=%s", c.name, len(timings), timings[24], timings[47], timings[48], timings[49])
	}
}
