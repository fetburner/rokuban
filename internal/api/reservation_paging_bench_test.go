package api

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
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

const reservationPagingBenchmarkPath = "/api/reservations/pages"

type reservationPagingBenchmarkCase struct {
	name   string
	legacy bool
	group  string
	after  bool
	// path は PR・既存全件以外の経路（B 案の試作と容量）。cursorBase は続きの経路。
	path       string
	cursorBase string
}

type reservationPagingBenchmarkResponse struct {
	code int
	body []byte
}

type reservationPagingBenchmarkSample struct {
	latency time.Duration
	bytes   int
	status  int
}

// TestReservationPagingBenchmark measures the production HTTP endpoints with and
// without concurrent reservation changes. The opt-in uses a disposable test
// database and writes every timed request to a new CSV file.
func TestReservationPagingBenchmark(t *testing.T) {
	samplesPath := os.Getenv("ROKUBAN_RESERVATION_PAGING_SAMPLES")
	if samplesPath == "" {
		t.Skip("ROKUBAN_RESERVATION_PAGING_SAMPLES not set")
	}
	file, err := os.OpenFile(samplesPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatalf("creating HTTP samples file: %v", err)
	}
	defer func() { _ = file.Close() }()
	pool := testutil.SetupDB(t)
	updateSite, updateProgram := seedReservationPagingBenchmark(t, pool)
	server := NewTestServer(t, pool)
	benchmark := reservationPagingBenchmark{
		pool: pool, baseURL: server.URL, client: server.Client(),
		updateSite: updateSite, updateProgram: updateProgram,
	}
	benchmark.client.Timeout = 10 * time.Second

	raw := csv.NewWriter(file)
	if err := raw.Write([]string{"phase", "concurrency", "route", "sample", "status", "latency_ns", "response_bytes"}); err != nil {
		t.Fatal(err)
	}

	cases := []reservationPagingBenchmarkCase{
		{name: "legacy", legacy: true},
		{name: "time_initial", group: "time"},
		{name: "time_continuation", group: "time", after: true},
		{name: "series_initial", group: "series"},
		{name: "series_continuation", group: "series", after: true},
		{name: "capacity_overages", path: "/api/capacity/overages?start=2026-01-01T00:00:00Z&end=2026-01-03T00:00:00Z"},
		{name: "b_time_initial", path: "/api/reservations/view?grouping=time&tz=Asia/Tokyo"},
		{name: "b_time_continuation", path: "/api/reservations/view?grouping=time&tz=Asia/Tokyo", after: true, cursorBase: "/api/reservations/view"},
		{name: "b_attention_initial", path: "/api/reservations/view?grouping=time&tz=Asia/Tokyo&only=attention"},
		{name: "b_series_initial", path: "/api/reservations/view?grouping=series&tz=Asia/Tokyo"},
		{name: "b_series_episodes", path: "/api/reservations/view?grouping=series&tz=Asia/Tokyo&group={firstGroup}"},
	}
	if only := os.Getenv("ROKUBAN_RESERVATION_PAGING_ONLY"); only != "" {
		cases = slices.DeleteFunc(cases, func(c reservationPagingBenchmarkCase) bool { return !slices.Contains(strings.Split(only, ","), c.name) })
	}
	for _, updating := range []bool{false, true} {
		for _, workers := range []int{1, 4, 8} {
			for _, spec := range cases {
				phase := "steady"
				if updating {
					phase = "updating"
				}
				t.Run(fmt.Sprintf("%s/%d/%s", phase, workers, spec.name), func(t *testing.T) {
					benchmark.measureHTTP(t, phase, workers, spec, raw)
				})
			}
		}
	}
	raw.Flush()
	if err := raw.Error(); err != nil {
		t.Fatal(err)
	}

	benchmark.measureJSON(t, cases)
}

type reservationPagingBenchmark struct {
	pool          *pgxpool.Pool
	baseURL       string
	client        *http.Client
	updateSite    string
	updateProgram int64
}

func seedReservationPagingBenchmark(t *testing.T, pool *pgxpool.Pool) (string, int64) {
	t.Helper()
	ctx := t.Context()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	seedReservationSeriesPoint(t, conn.Conn(), 2000, 134000, 50)
	// B 案の要確認を測るため、容量判定が働く形にする。4 時間ごとの 1 時間だけ 12 局が
	// 同時に走り（GR 8 本で不足）、残りは 6 局に収まる。
	if _, err := conn.Exec(ctx, `
UPDATE program_snapshots SET channel = CASE WHEN (program_id / 60) % 4 = 0 THEN (program_id % 12)::text
                                            ELSE (program_id % 6)::text END;
INSERT INTO tuner_sync (site, tuner_index, name, types, is_available, is_fault)
SELECT 'bench', i, format('gr%s', i), ARRAY['GR'], true, false FROM generate_series(0, 7) AS s(i);
ANALYZE program_snapshots;
`, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatal(err)
	}
	_, err = conn.Exec(ctx, `
INSERT INTO recordings (
  source, site, network_id, service_id, event_id, service_name, channel_type, channel,
  title, program_start_at, program_duration_ms, status, genres
)
SELECT 'manual', 'bench', 32678, 5168, g+2000, 'benchmark', 'GR', '27',
       format('シリーズ%s 第%s回', lpad((g % 141)::text, 3, '0'), g),
       timestamptz '2020-01-01 00:00:00+00' + g*interval '1 minute', 1800000, 'finished', '[]'::jsonb
FROM generate_series(1,72999) g;
ANALYZE recordings;
`, pgx.QueryExecModeSimpleProtocol)
	if err != nil {
		t.Fatal(err)
	}
	var records, bookings, rules, epg int
	var version string
	var updateSite string
	var updateProgram int64
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM recordings), (SELECT count(*) FROM reservations),
(SELECT count(*) FROM label_rules), (SELECT count(*) FROM epg_programs), current_setting('server_version')`).Scan(&records, &bookings, &rules, &epg, &version); err != nil {
		t.Fatal(err)
	}
	if records != 73000 || bookings != 2000 || rules != 50 || epg != 135980 {
		t.Fatalf("bad fixture %d %d %d %d", records, bookings, rules, epg)
	}
	if err := pool.QueryRow(ctx, `SELECT site, program_id FROM program_snapshots ORDER BY site, program_id LIMIT 1`).Scan(&updateSite, &updateProgram); err != nil {
		t.Fatal(err)
	}
	t.Logf("SQL PostgreSQL %s; GOMAXPROCS=%d; recordings=%d reservations=%d rules=%d EPG=%d", version, runtime.GOMAXPROCS(0), records, bookings, rules, epg)
	return updateSite, updateProgram
}

func (b reservationPagingBenchmark) fetch(path string) (reservationPagingBenchmarkResponse, error) {
	res, err := b.client.Get(b.baseURL + path)
	if err != nil {
		return reservationPagingBenchmarkResponse{}, err
	}
	defer func() { _ = res.Body.Close() }()
	body, err := io.ReadAll(res.Body)
	return reservationPagingBenchmarkResponse{code: res.StatusCode, body: body}, err
}

func (b reservationPagingBenchmark) loadCursor(path string, base ...string) (string, error) {
	page, err := b.fetch(path)
	if err != nil {
		return "", err
	}
	if page.code != http.StatusOK {
		return "", fmt.Errorf("first page %d: %s", page.code, page.body)
	}
	var fields struct{ NextCursor string }
	if err := json.Unmarshal(page.body, &fields); err != nil {
		return "", err
	}
	if fields.NextCursor == "" {
		return "", fmt.Errorf("missing next cursor")
	}
	prefix := reservationPagingBenchmarkPath
	if len(base) > 0 && base[0] != "" {
		prefix = base[0]
	}
	return prefix + "?cursor=" + url.QueryEscape(fields.NextCursor), nil
}

func (b reservationPagingBenchmark) measureHTTP(t *testing.T, phase string, workers int, spec reservationPagingBenchmarkCase, raw *csv.Writer) {
	ctx := t.Context()
	path := reservationPagingBenchmarkPath + "?grouping=" + spec.group
	if spec.legacy {
		path = "/api/reservations"
	}
	if spec.path != "" {
		path = spec.path
	}
	if strings.Contains(path, "{firstGroup}") {
		key, err := b.firstSeriesGroup()
		if err != nil {
			t.Fatal(err)
		}
		path = strings.ReplaceAll(path, "{firstGroup}", url.QueryEscape(key))
	}
	firstPath := path
	if spec.after {
		continuation, err := b.loadCursor(firstPath, spec.cursorBase)
		if err != nil {
			t.Fatal(err)
		}
		path = continuation
	}
	for range 8 {
		got, err := b.fetch(path)
		if err != nil {
			t.Fatal(err)
		}
		if got.code != http.StatusOK {
			t.Fatalf("warmup: %d %s", got.code, got.body)
		}
	}

	const count = 120
	samples := make([]reservationPagingBenchmarkSample, count)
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
			workerPath := path
			for sample := thread; sample < count; sample += workers {
				now := time.Now()
				response, err := b.fetch(workerPath)
				samples[sample] = reservationPagingBenchmarkSample{latency: time.Since(now), bytes: len(response.body), status: response.code}
				if err != nil {
					errs[thread] = err
					return
				}
				if response.code == http.StatusConflict && spec.after && phase == "updating" {
					workerPath, err = b.loadCursor(firstPath, spec.cursorBase)
					if err != nil {
						errs[thread] = err
						return
					}
				} else if response.code != http.StatusOK {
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
	t.Logf("HTTP runs=%d duration=%s updates=%d Go bytes/request=%d allocs/request=%d", count, duration, updates,
		(after.TotalAlloc-before.TotalAlloc)/count, (after.Mallocs-before.Mallocs)/count)
	for _, code := range []int{0, http.StatusOK, http.StatusConflict} {
		var timings []time.Duration
		over := 0
		minBytes, maxBytes := math.MaxInt, 0
		for _, sample := range samples {
			if code != 0 && sample.status != code {
				continue
			}
			timings = append(timings, sample.latency)
			if sample.latency > 50*time.Millisecond {
				over++
			}
			minBytes = min(minBytes, sample.bytes)
			maxBytes = max(maxBytes, sample.bytes)
		}
		if len(timings) == 0 {
			continue
		}
		slices.Sort(timings)
		pct := func(p float64) time.Duration { return timings[int(math.Ceil(float64(len(timings))*p))-1] }
		t.Logf("HTTP status=%d n=%d bytes=%d–%d p50=%s p95=%s p99=%s max=%s >50ms=%d",
			code, len(timings), minBytes, maxBytes, pct(.5), pct(.95), pct(.99), pct(1), over)
	}
	for i, sample := range samples {
		if err := raw.Write([]string{phase, strconv.Itoa(workers), spec.name, strconv.Itoa(i + 1), strconv.Itoa(sample.status),
			strconv.FormatInt(sample.latency.Nanoseconds(), 10), strconv.Itoa(sample.bytes)}); err != nil {
			t.Fatal(err)
		}
	}
}

func (b reservationPagingBenchmark) measureJSON(t *testing.T, cases []reservationPagingBenchmarkCase) {
	ctx := t.Context()
	handler := &Server{reservationStore: pgstore.NewReservations(b.pool)}
	for _, spec := range cases {
		if spec.path != "" {
			continue
		}
		t.Run("serialization/"+spec.name, func(t *testing.T) {
			var visit func(http.ResponseWriter) error
			if spec.legacy {
				answer, err := handler.ListReservations(ctx, ListReservationsRequestObject{})
				if err != nil {
					t.Fatal(err)
				}
				visit = answer.VisitListReservationsResponse
			} else {
				mode := ListReservationPagesParamsGrouping(spec.group)
				req := ListReservationPagesRequestObject{Params: ListReservationPagesParams{Grouping: &mode}}
				if spec.after {
					route, err := b.loadCursor(reservationPagingBenchmarkPath + "?grouping=" + spec.group)
					if err != nil {
						t.Fatal(err)
					}
					parsed, err := url.Parse(route)
					if err != nil {
						t.Fatal(err)
					}
					cursor := parsed.Query().Get("cursor")
					req.Params.Cursor = &cursor
				}
				answer, err := handler.ListReservationPages(ctx, req)
				if err != nil {
					t.Fatal(err)
				}
				if _, ok := answer.(ListReservationPages200JSONResponse); !ok {
					t.Fatalf("unexpected response %T", answer)
				}
				visit = answer.VisitListReservationPagesResponse
			}
			timings := make([]time.Duration, 50)
			for n := range timings {
				recorder := httptest.NewRecorder()
				start := time.Now()
				if err := visit(recorder); err != nil {
					t.Fatal(err)
				}
				timings[n] = time.Since(start)
			}
			slices.Sort(timings)
			t.Logf("JSON response encode only n=%d p50=%s p95=%s p99=%s max=%s", len(timings),
				timings[24], timings[47], timings[49], timings[49])
		})
	}
}

func (b reservationPagingBenchmark) firstSeriesGroup() (string, error) {
	got, err := b.fetch("/api/reservations/view?grouping=series&tz=Asia/Tokyo")
	if err != nil {
		return "", err
	}
	var view ReservationView
	if err := json.Unmarshal(got.body, &view); err != nil {
		return "", err
	}
	for _, group := range view.Groups {
		if group.Series != nil {
			return group.Key, nil
		}
	}
	return "", fmt.Errorf("no series group")
}
