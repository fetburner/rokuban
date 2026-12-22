package api

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db"
	"github.com/fetburner/rokuban/internal/testutil"
)

// 冷えたキャッシュの測定（TestRecordingQuery_ColdCacheBenchmark）は、専用の PostgreSQL を何度も再起動する。
// 環境変数は scripts/cold-bench.sh が作った使い捨てのクラスタを指す。手で渡すときも、データディレクトリに
// coldBenchMarkerFile が無ければ、初期化も再起動もせずに失敗する。
const (
	// coldBenchDatabaseURL は、専用のクラスタの中の測定用の DB である。測定はこの DB を移行して表を空にする。
	coldBenchDatabaseURL = "ROKUBAN_COLD_BENCH_DATABASE_URL"
	// coldBenchPGData は、専用のクラスタのデータディレクトリ（絶対パス）である。
	coldBenchPGData = "ROKUBAN_COLD_BENCH_PGDATA"
	// coldBenchPGCtl は pg_ctl のパスである。空なら PATH の pg_ctl を使う。
	coldBenchPGCtl = "ROKUBAN_COLD_BENCH_PG_CTL"
	// coldBenchRunAs は、pg_ctl を実行する OS のユーザーである。空ならテストと同じユーザーで実行する。
	coldBenchRunAs = "ROKUBAN_COLD_BENCH_RUN_AS"
)

// coldBenchMarkerFile は、使い捨てのクラスタだと示す印のファイルである。scripts/cold-bench.sh が initdb の直後に書く。
const coldBenchMarkerFile = "rokuban-cold-bench"

// coldBenchMarkerContent は、印のファイルの中身である。名前だけ同じ別のファイルでは動かない。
const coldBenchMarkerContent = "rokuban cold-cache benchmark: this cluster is disposable\n"

// coldBenchTrials は、初回と再取得、EXPLAIN をそれぞれ何回の再起動で測るかである。
const coldBenchTrials = 5

// checkColdBenchMarker は、pgdata が印のファイルを持つ使い捨てのクラスタかを確かめる。
func checkColdBenchMarker(pgdata string) error {
	if !filepath.IsAbs(pgdata) {
		return fmt.Errorf("%s must be an absolute path, got %q", coldBenchPGData, pgdata)
	}
	content, err := os.ReadFile(filepath.Join(pgdata, coldBenchMarkerFile))
	if err != nil {
		return fmt.Errorf("%s is not a disposable cold-cache cluster: %w", pgdata, err)
	}
	if string(content) != coldBenchMarkerContent {
		return fmt.Errorf("%s is not a disposable cold-cache cluster: unexpected marker %q", pgdata, content)
	}
	return nil
}

// validateColdBenchTarget は、測定が初期化と再起動をしてよい相手かを確かめる。印のファイルに加え、
// 接続した server のデータディレクトリが pgdata と同じで、測定用の URL が通常のテストや
// ほかの測定の DB と違うことを求める。どれかが欠ければ、何も書かず何も再起動しない。
func validateColdBenchTarget(pgdata, serverDataDir, databaseURL string, sharedURLs []string) error {
	if err := checkColdBenchMarker(pgdata); err != nil {
		return err
	}
	if !sameDir(pgdata, serverDataDir) {
		return fmt.Errorf("the server at %s runs from %q, not from %s=%q", coldBenchDatabaseURL, serverDataDir, coldBenchPGData, pgdata)
	}
	for _, shared := range sharedURLs {
		if shared != "" && shared == databaseURL {
			return fmt.Errorf("%s points at a shared database (%s)", coldBenchDatabaseURL, shared)
		}
	}
	return nil
}

// sameDir は、2 つのパスが同じディレクトリを指すかを返す。シンボリックリンクは解決して比べる。
func sameDir(a, b string) bool {
	resolve := func(path string) string {
		if resolved, err := filepath.EvalSymlinks(path); err == nil {
			return resolved
		}
		return filepath.Clean(path)
	}
	return a != "" && b != "" && resolve(a) == resolve(b)
}

// coldBenchServer は、専用のクラスタを pg_ctl で再起動する。再起動のたびに印のファイルを確かめ直す。
type coldBenchServer struct {
	pgdata string
	pgCtl  string
	runAs  string
	// run は外部コマンドを実行する。テストでは差し替えて、実行されたかを数える。
	run func(ctx context.Context, name string, args ...string) error
}

// command は、再起動に実行するコマンドである。サーバーのログはクラスタの中に書き、pg_ctl の出力を開いたままにしない。
func (s coldBenchServer) command() (string, []string) {
	pgCtl := cmp.Or(s.pgCtl, "pg_ctl")
	args := []string{"-D", s.pgdata, "-l", filepath.Join(s.pgdata, "cold-bench.log"), "-m", "fast", "-w", "restart"}
	if s.runAs == "" {
		return pgCtl, args
	}
	return "runuser", append([]string{"-u", s.runAs, "--", pgCtl}, args...)
}

// restart は、印のファイルがあるときだけクラスタを再起動する。
func (s coldBenchServer) restart(ctx context.Context) error {
	if err := checkColdBenchMarker(s.pgdata); err != nil {
		return err
	}
	name, args := s.command()
	return s.run(ctx, name, args...)
}

// runColdBenchCommand は、コマンドを実行して、失敗したら出力を添えて返す。
func runColdBenchCommand(ctx context.Context, name string, args ...string) error {
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w (output: %s)", name, strings.Join(args, " "), err, out)
	}
	return nil
}

// coldBenchRequest は、ホームが録画を取る要求 1 本である。
type coldBenchRequest struct {
	name   string
	path   string
	status string
	from   *time.Time
	to     *time.Time
	limit  int
	// sendLimit が偽なら limit を送らず、既定の上限に任せる。
	sendLimit bool
}

// url は、要求の URL のパスとクエリである。
func (r coldBenchRequest) url() string {
	query := url.Values{"status": {r.status}}
	if r.from != nil {
		query.Set("from", r.from.Format(time.RFC3339))
	}
	if r.to != nil {
		query.Set("to", r.to.Format(time.RFC3339))
	}
	if r.sendLimit {
		query.Set("limit", fmt.Sprint(r.limit))
	}
	return r.path + "?" + query.Encode()
}

// expected は、要求が返すべき録画の ID を返す順に並べる。ごみ箱を除き、失敗だけは置き換え済みも除く。
func (r coldBenchRequest) expected(rows []recordingDistributionRow) []int64 {
	var matched []recordingDistributionRow
	for _, row := range rows {
		if row.deleted || row.status != r.status || (r.status == "failed" && row.superseded) {
			continue
		}
		if (r.from != nil && row.start.Before(*r.from)) || (r.to != nil && !row.start.Before(*r.to)) {
			continue
		}
		matched = append(matched, row)
	}
	slices.SortFunc(matched, func(a, b recordingDistributionRow) int {
		return cmp.Or(b.start.Compare(a.start), cmp.Compare(b.id, a.id))
	})
	ids := []int64{}
	for _, row := range matched[:min(len(matched), r.limit)] {
		ids = append(ids, row.id)
	}
	return ids
}

// coldBenchRequests は、web/src/pages/home-data.ts がホームを開くときに録画を取る要求である。
// 「今」は分布の seed と同じ時刻にし、時間軸の窓は今日 0 時の 24 時間前から 2 日後の 0 時までにする。
func coldBenchRequests() []coldBenchRequest {
	now := recordingDistributionNow
	dayStart := now.Truncate(24 * time.Hour)
	lookback := dayStart.Add(-24 * time.Hour)
	windowEnd := dayStart.Add(48 * time.Hour)
	warningFrom := now.Add(-7 * 24 * time.Hour).Truncate(time.Hour)
	return []coldBenchRequest{
		{name: "list_recording", path: "/api/recordings", status: "recording", limit: defaultRecordingsLimit},
		{name: "list_finished", path: "/api/recordings", status: "finished", limit: 20, sendLimit: true},
		{name: "list_failed_warning", path: "/api/recordings", status: "failed", from: &warningFrom, limit: 20, sendLimit: true},
		{name: "timeline_recording", path: "/api/recordings/timeline", status: "recording", limit: 200, sendLimit: true},
		{name: "timeline_finished", path: "/api/recordings/timeline", status: "finished", from: &lookback, to: &windowEnd, limit: 200, sendLimit: true},
		{name: "timeline_failed", path: "/api/recordings/timeline", status: "failed", from: &lookback, to: &windowEnd, limit: 200, sendLimit: true},
	}
}

// coldBenchParallelGroups は、ホームのモードごとに同時に出る録画の要求である。
// 見るモードは録画中・完了・失敗の一覧を、管理モードは完了・失敗の一覧と時間軸の 3 本を同時に取る。
var coldBenchParallelGroups = []struct {
	name     string
	requests []string
}{
	{name: "parallel_watch", requests: []string{"list_recording", "list_finished", "list_failed_warning"}},
	{name: "parallel_ops", requests: []string{"list_finished", "list_failed_warning", "timeline_recording", "timeline_finished", "timeline_failed"}},
}

// coldFetch は、再起動の直後に 1 本の要求を 2 回送った結果である。
type coldFetch struct {
	first, again time.Duration
	body         []byte
}

// fetchColdBench は gzip を受け付けると名乗って GET し、本文を伸長して返す。wall は本文を読み終えるまでである。
func fetchColdBench(ctx context.Context, client *http.Client, rawURL string) (time.Duration, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Accept-Encoding", "gzip")
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	wall := time.Since(start)
	if err != nil {
		return 0, nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return 0, nil, fmt.Errorf("GET %s: status %d (body=%s)", rawURL, resp.StatusCode, body)
	}
	if resp.Header.Get("Content-Encoding") == "gzip" {
		zr, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			return 0, nil, err
		}
		if body, err = io.ReadAll(zr); err != nil {
			return 0, nil, err
		}
	}
	return wall, body, nil
}

// responseIDs は、録画一覧と時間軸の応答から ID を順に取り出す。
func responseIDs(t *testing.T, body []byte) []int64 {
	t.Helper()
	var items []struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal(body, &items); err != nil {
		t.Fatalf("decoding the response: %v", err)
	}
	ids := make([]int64, len(items))
	for i, item := range items {
		ids[i] = item.ID
	}
	return ids
}

// coldBenchHarness は、再起動の直後の API を組み直す。再起動で切れた接続を使わないよう、プールごと作り直す。
type coldBenchHarness struct {
	cfg     *pgxpool.Config
	restart func(ctx context.Context) error
}

// coldAPI は、再起動の直後に組んだ API サーバーとその接続である。
type coldAPI struct {
	pool   *pgxpool.Pool
	srv    *httptest.Server
	client *http.Client
}

func (a coldAPI) close() {
	a.client.CloseIdleConnections()
	a.srv.Close()
	a.pool.Close()
}

// start は restart が真なら DB を再起動し、新しいプールに conns 本の接続を張ってから API サーバーを組む。
// 接続を張るときの問い合わせは録画の表を読まないので、再起動の後なら録画のブロックはまだ共有バッファに無い。
// 再起動しないときも接続は新しいので、接続ごとのカタログのキャッシュは空から始まる。
func (h coldBenchHarness) start(t *testing.T, ctx context.Context, conns int, restart bool) coldAPI {
	t.Helper()
	if restart {
		if err := h.restart(ctx); err != nil {
			t.Fatalf("restarting the cold-cache database: %v", err)
		}
	}
	cfg := h.cfg.Copy()
	cfg.MinConns = 0
	cfg.MaxConns = int32(max(conns, 4))
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connecting after the restart: %v", err)
	}
	held := make([]*pgxpool.Conn, 0, conns)
	for range conns {
		conn, err := pool.Acquire(ctx)
		if err != nil {
			pool.Close()
			t.Fatalf("opening a connection after the restart: %v", err)
		}
		held = append(held, conn)
	}
	for _, conn := range held {
		conn.Release()
	}
	srv := httptest.NewServer(NewRouter(defaultTestRouterConfig(pool)))
	client := &http.Client{Transport: &http.Transport{DisableCompression: true, MaxIdleConnsPerHost: max(conns, 4)}}
	return coldAPI{pool: pool, srv: srv, client: client}
}

// fetchOne は、新しい接続で 1 本の要求を送り、同じ要求をすぐもう 1 回送る。restart が真なら、接続の前に DB を再起動する。
// 2 回の応答が違えば失敗する。
func (h coldBenchHarness) fetchOne(t *testing.T, ctx context.Context, req coldBenchRequest, restart bool) coldFetch {
	t.Helper()
	api := h.start(t, ctx, 1, restart)
	defer api.close()
	first, firstBody, err := fetchColdBench(ctx, api.client, api.srv.URL+req.url())
	if err != nil {
		t.Fatalf("%s first fetch: %v", req.name, err)
	}
	again, againBody, err := fetchColdBench(ctx, api.client, api.srv.URL+req.url())
	if err != nil {
		t.Fatalf("%s refetch: %v", req.name, err)
	}
	if !bytes.Equal(firstBody, againBody) {
		t.Fatalf("%s: the first fetch and the refetch returned different bodies:\nfirst %s\nagain %s", req.name, firstBody, againBody)
	}
	return coldFetch{first: first, again: again, body: firstBody}
}

// fetchParallel は、再起動の直後に要求をすべて同時に送り、全部がそろうまでを測る。続けて同じ要求を同時に送り直す。
// 応答は 1 本ずつ送ったときの本文と一致しなければ失敗する。
func (h coldBenchHarness) fetchParallel(t *testing.T, ctx context.Context, reqs []coldBenchRequest, want map[string][]byte) (first, again time.Duration) {
	t.Helper()
	api := h.start(t, ctx, len(reqs), true)
	defer api.close()
	round := func(label string) time.Duration {
		bodies := make([][]byte, len(reqs))
		errs := make([]error, len(reqs))
		var wg sync.WaitGroup
		start := time.Now()
		for i, req := range reqs {
			wg.Go(func() {
				_, bodies[i], errs[i] = fetchColdBench(ctx, api.client, api.srv.URL+req.url())
			})
		}
		wg.Wait()
		wall := time.Since(start)
		if err := errors.Join(errs...); err != nil {
			t.Fatalf("%s: %v", label, err)
		}
		for i, req := range reqs {
			if !bytes.Equal(bodies[i], want[req.name]) {
				t.Fatalf("%s %s: the parallel fetch returned a different body:\ngot  %s\nwant %s", label, req.name, bodies[i], want[req.name])
			}
		}
		return wall
	}
	first = round("first parallel fetch")
	again = round("parallel refetch")
	return first, again
}

// coldExplain は、1 本の文を EXPLAIN (ANALYZE, BUFFERS) した結果である。ブロック数は計画と実行を分けて数える。
type coldExplain struct {
	planning, execution time.Duration
	planHit, planRead   int64
	execHit, execRead   int64
	// ioRead は track_io_timing が有効なときの、共有バッファへの読み込みにかかった時間である。
	ioRead time.Duration
	scan   sparseRecordingsScan
}

func (e coldExplain) add(other coldExplain) coldExplain {
	return coldExplain{
		planning: e.planning + other.planning, execution: e.execution + other.execution,
		planHit: e.planHit + other.planHit, planRead: e.planRead + other.planRead,
		execHit: e.execHit + other.execHit, execRead: e.execRead + other.execRead,
		ioRead: e.ioRead + other.ioRead,
		scan: sparseRecordingsScan{
			rowsRead: e.scan.rowsRead + other.scan.rowsRead, removedByFilter: e.scan.removedByFilter + other.scan.removedByFilter,
			loops: e.scan.loops + other.scan.loops, hitBlocks: e.scan.hitBlocks + other.scan.hitBlocks,
			readBlocks: e.scan.readBlocks + other.scan.readBlocks, nodes: strings.Trim(e.scan.nodes+", "+other.scan.nodes, ", "),
		},
	}
}

// explainCold は文を EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) して、計画と実行の時間とブロック数を返す。
// 毎回計画させる（QueryExecModeExec）。ストアの一覧も同じ方式で送る。
func explainCold(ctx context.Context, conn *pgx.Conn, sql string, args []any) (coldExplain, error) {
	params := make([]any, 0, len(args)+1)
	params = append(params, pgx.QueryExecModeExec)
	for _, arg := range args {
		if _, ok := arg.(pgx.QueryExecMode); ok {
			continue
		}
		params = append(params, arg)
	}
	var raw []byte
	if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, params...).Scan(&raw); err != nil {
		return coldExplain{}, fmt.Errorf("EXPLAIN: %w", err)
	}
	var plans []struct {
		Plan          map[string]any     `json:"Plan"`
		Planning      map[string]float64 `json:"Planning"`
		PlanningTime  float64            `json:"Planning Time"`
		ExecutionTime float64            `json:"Execution Time"`
	}
	if err := json.Unmarshal(raw, &plans); err != nil {
		return coldExplain{}, fmt.Errorf("decoding EXPLAIN: %w", err)
	}
	if len(plans) != 1 {
		return coldExplain{}, fmt.Errorf("EXPLAIN returned %d plans, want 1", len(plans))
	}
	p := plans[0]
	number := func(key string) float64 {
		value, _ := p.Plan[key].(float64)
		return value
	}
	millis := func(ms float64) time.Duration { return time.Duration(ms * float64(time.Millisecond)) }
	return coldExplain{
		planning:  millis(p.PlanningTime),
		execution: millis(p.ExecutionTime),
		planHit:   int64(p.Planning["Shared Hit Blocks"]),
		planRead:  int64(p.Planning["Shared Read Blocks"]),
		execHit:   int64(number("Shared Hit Blocks")),
		execRead:  int64(number("Shared Read Blocks")),
		// PostgreSQL 16 は "I/O Read Time"、17 からは "Shared I/O Read Time" と呼ぶ。
		ioRead: millis(number("I/O Read Time") + number("Shared I/O Read Time")),
		scan:   recordingsScanOfPlan(p.Plan),
	}, nil
}

// explainOne は、新しい接続で要求の文を EXPLAIN し、同じ接続ですぐもう 1 回 EXPLAIN する。restart が真なら、
// 接続の前に DB を再起動する。1 本の要求が送る文が複数あれば、順に送って足し合わせる。
func (h coldBenchHarness) explainOne(t *testing.T, ctx context.Context, statements []recordedStatement, restart bool) (first, again coldExplain) {
	t.Helper()
	if restart {
		if err := h.restart(ctx); err != nil {
			t.Fatalf("restarting the cold-cache database: %v", err)
		}
	}
	conn, err := pgx.ConnectConfig(ctx, h.cfg.ConnConfig.Copy())
	if err != nil {
		t.Fatalf("connecting after the restart: %v", err)
	}
	defer func() { _ = conn.Close(ctx) }()
	round := func() coldExplain {
		var total coldExplain
		for _, stmt := range statements {
			result, err := explainCold(ctx, conn, stmt.sql, stmt.args)
			if err != nil {
				t.Fatal(err)
			}
			total = total.add(result)
		}
		return total
	}
	first = round()
	again = round()
	return first, again
}

// queryOne は、新しい接続で要求の文をそのまま送り、結果を読み終えるまでを測る。同じ接続ですぐもう 1 回送る。
// restart が真なら、接続の前に DB を再起動する。HTTP と Go の処理を除いた、DB と接続の分だけの時間である。
func (h coldBenchHarness) queryOne(t *testing.T, ctx context.Context, statements []recordedStatement, restart bool) (first, again time.Duration) {
	t.Helper()
	if restart {
		if err := h.restart(ctx); err != nil {
			t.Fatalf("restarting the cold-cache database: %v", err)
		}
	}
	conn, err := pgx.ConnectConfig(ctx, h.cfg.ConnConfig.Copy())
	if err != nil {
		t.Fatalf("connecting: %v", err)
	}
	defer func() { _ = conn.Close(ctx) }()
	round := func() time.Duration {
		start := time.Now()
		for _, stmt := range statements {
			rows, err := conn.Query(ctx, stmt.sql, stmt.args...)
			if err != nil {
				t.Fatalf("querying: %v", err)
			}
			for rows.Next() {
				_ = rows.RawValues()
			}
			if err := rows.Err(); err != nil {
				t.Fatalf("reading the rows: %v", err)
			}
		}
		return time.Since(start)
	}
	first = round()
	again = round()
	return first, again
}

// captureStatements は、要求ごとにストアが送る文を記録する。記録に使う接続は、測定の前の再起動で捨てる。
func captureStatements(t *testing.T, ctx context.Context, cfg *pgxpool.Config, reqs []coldBenchRequest) map[string][]recordedStatement {
	t.Helper()
	recorder := &recordingQueryRecorder{}
	traced := cfg.Copy()
	traced.ConnConfig.Tracer = recorder
	pool, err := pgxpool.NewWithConfig(ctx, traced)
	if err != nil {
		t.Fatalf("connecting the traced pool: %v", err)
	}
	defer pool.Close()
	srv := httptest.NewServer(NewRouter(defaultTestRouterConfig(pool)))
	defer srv.Close()
	client := &http.Client{}
	defer client.CloseIdleConnections()
	statements := map[string][]recordedStatement{}
	for _, req := range reqs {
		recorder.reset()
		if _, _, err := fetchColdBench(ctx, client, srv.URL+req.url()); err != nil {
			t.Fatalf("%s: %v", req.name, err)
		}
		sent := recorder.take()
		if len(sent) == 0 {
			t.Fatalf("%s sent no statements", req.name)
		}
		statements[req.name] = sent
	}
	return statements
}

// seedColdBenchJoins は、完了の録画に原本と置き場を付け、一覧が結ぶ表（同期・検査・ドロップ・CM・チャプター）を埋める。
// 冷えたキャッシュでは、結ぶ表のブロックも読み込みに数えたいので、空にしない。
func seedColdBenchJoins(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `
INSERT INTO media_assets (recording_id, kind, size_bytes)
SELECT id, 'original', 1 FROM recordings WHERE status = 'finished';

INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state)
SELECT a.id, 'bench', format('bench/%s', a.recording_id), a.derived_generation, 'active'
FROM media_assets a;
`, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("seeding media assets: %v", err)
	}
	seedRecordingScanBenchmark(t, pool)
	if _, err := pool.Exec(context.Background(), "VACUUM ANALYZE"); err != nil {
		t.Fatalf("vacuum-analyzing: %v", err)
	}
}

// coldBenchCase は、1 つの seed の上で測った要求ごとの結果である。
// fetches・queries・explains は再起動の直後、fresh の付くものは再起動せずに新しい接続を張った直後である。
type coldBenchCase struct {
	fetches       map[string][]coldFetch
	freshFetches  map[string][]coldFetch
	parallel      map[string][][2]time.Duration
	queries       map[string][][2]time.Duration
	freshQueries  map[string][][2]time.Duration
	explains      map[string][][2]coldExplain
	freshExplains map[string][][2]coldExplain
}

// measureColdBench は、要求ごとに初回と再取得、同時に出る要求のまとまりの初回と再取得、EXPLAIN の 1 回目と 2 回目を
// trials 回ずつ測る。どれも測る前に DB を再起動する。共有バッファと接続ごとのキャッシュの効き目を分けるため、
// 要求ごとの取得と EXPLAIN は、再起動せずに新しい接続を張った直後でも測る。
// 応答は期待する ID と、初回と再取得の一致を毎回確かめる。
func measureColdBench(t *testing.T, ctx context.Context, h coldBenchHarness, rows []recordingDistributionRow, trials int, explain bool) coldBenchCase {
	t.Helper()
	reqs := coldBenchRequests()
	byName := map[string]coldBenchRequest{}
	for _, req := range reqs {
		byName[req.name] = req
	}
	var statements map[string][]recordedStatement
	if explain {
		statements = captureStatements(t, ctx, h.cfg, reqs)
	}
	result := coldBenchCase{
		fetches: map[string][]coldFetch{}, freshFetches: map[string][]coldFetch{}, parallel: map[string][][2]time.Duration{},
		queries: map[string][][2]time.Duration{}, freshQueries: map[string][][2]time.Duration{},
		explains: map[string][][2]coldExplain{}, freshExplains: map[string][][2]coldExplain{},
	}
	bodies := map[string][]byte{}
	for trial := range trials {
		for _, req := range reqs {
			fetch := h.fetchOne(t, ctx, req, true)
			if got, want := responseIDs(t, fetch.body), req.expected(rows); !slices.Equal(got, want) {
				t.Fatalf("%s returned %v, want %v", req.name, got, want)
			}
			if trial > 0 && !bytes.Equal(fetch.body, bodies[req.name]) {
				t.Fatalf("%s: trial %d returned a different body from the first trial", req.name, trial)
			}
			bodies[req.name] = fetch.body
			result.fetches[req.name] = append(result.fetches[req.name], fetch)
			fresh := h.fetchOne(t, ctx, req, false)
			if !bytes.Equal(fresh.body, fetch.body) {
				t.Fatalf("%s: a new connection without a restart returned a different body", req.name)
			}
			result.freshFetches[req.name] = append(result.freshFetches[req.name], fresh)
		}
		for _, group := range coldBenchParallelGroups {
			groupReqs := make([]coldBenchRequest, len(group.requests))
			for i, name := range group.requests {
				groupReqs[i] = byName[name]
			}
			first, again := h.fetchParallel(t, ctx, groupReqs, bodies)
			result.parallel[group.name] = append(result.parallel[group.name], [2]time.Duration{first, again})
		}
		if explain {
			for _, req := range reqs {
				first, again := h.explainOne(t, ctx, statements[req.name], true)
				result.explains[req.name] = append(result.explains[req.name], [2]coldExplain{first, again})
				first, again = h.explainOne(t, ctx, statements[req.name], false)
				result.freshExplains[req.name] = append(result.freshExplains[req.name], [2]coldExplain{first, again})
				queryFirst, queryAgain := h.queryOne(t, ctx, statements[req.name], true)
				result.queries[req.name] = append(result.queries[req.name], [2]time.Duration{queryFirst, queryAgain})
				queryFirst, queryAgain = h.queryOne(t, ctx, statements[req.name], false)
				result.freshQueries[req.name] = append(result.freshQueries[req.name], [2]time.Duration{queryFirst, queryAgain})
			}
		}
	}
	return result
}

// TestRecordingColdFetch_SmallSeed は、冷えたキャッシュの測定と同じ手順を、再起動の代わりにプールの作り直しで流す。
// 初回と再取得、同時の取得が同じ応答を返し、どれも生成した行から求めた ID と一致することを、通常のテストの DB で確かめる。
func TestRecordingColdFetch_SmallSeed(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	rows := generateRecordingDistribution(recordingDistributionSpec{history: 2_000, failRate: 0.05, inProgress: 2, seed: 2646})
	loadRecordingDistribution(t, pool, rows)
	seedColdBenchJoins(t, pool)

	nonEmpty := 0
	for _, req := range coldBenchRequests() {
		if len(req.expected(rows)) > 0 {
			nonEmpty++
		}
	}
	if nonEmpty != len(coldBenchRequests()) {
		t.Fatalf("%d of %d requests expect recordings; the small seed must make every request return some", nonEmpty, len(coldBenchRequests()))
	}

	restarts := 0
	h := coldBenchHarness{cfg: pool.Config(), restart: func(context.Context) error { restarts++; return nil }}
	result := measureColdBench(t, ctx, h, rows, 2, true)
	if want := 2 * (len(coldBenchRequests())*3 + len(coldBenchParallelGroups)); restarts != want {
		t.Fatalf("restarted %d times, want %d (one before every cold fetch and EXPLAIN, none before the new-connection ones)", restarts, want)
	}
	for _, req := range coldBenchRequests() {
		if got, fresh := len(result.fetches[req.name]), len(result.freshFetches[req.name]); got != 2 || fresh != 2 {
			t.Fatalf("%s: %d fetches after a restart and %d on a new connection, want 2 each", req.name, got, fresh)
		}
		explains := result.explains[req.name]
		if len(result.queries[req.name]) != 2 || len(result.freshQueries[req.name]) != 2 {
			t.Fatalf("%s: %d SQL pairs after a restart and %d on a new connection, want 2 each",
				req.name, len(result.queries[req.name]), len(result.freshQueries[req.name]))
		}
		if len(explains) != 2 || len(result.freshExplains[req.name]) != 2 {
			t.Fatalf("%s: %d EXPLAIN pairs after a restart and %d on a new connection, want 2 each",
				req.name, len(explains), len(result.freshExplains[req.name]))
		}
		if explains[0][0].scan.loops == 0 {
			t.Fatalf("%s: EXPLAIN found no scan of recordings", req.name)
		}
	}
}

// TestColdBenchTarget_RefusesSharedDatabases は、専用の印が無いクラスタや、通常のテストの DB を指す URL では、
// 測定が初期化も再起動もしないことを確かめる。
func TestColdBenchTarget_RefusesSharedDatabases(t *testing.T) {
	t.Parallel()
	marked := t.TempDir()
	if err := os.WriteFile(filepath.Join(marked, coldBenchMarkerFile), []byte(coldBenchMarkerContent), 0o600); err != nil {
		t.Fatal(err)
	}
	unmarked := t.TempDir()
	forged := t.TempDir()
	if err := os.WriteFile(filepath.Join(forged, coldBenchMarkerFile), []byte("yes\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	const benchURL = "postgres:///rokuban_cold_bench?host=/tmp/cold"
	const testURL = "postgres:///postgres?host=/var/run/postgresql"

	if err := validateColdBenchTarget(marked, marked, benchURL, []string{testURL, ""}); err != nil {
		t.Fatalf("the marked cluster was refused: %v", err)
	}
	refused := []struct {
		name                         string
		pgdata, serverDataDir, dbURL string
	}{
		{name: "no marker", pgdata: unmarked, serverDataDir: unmarked, dbURL: benchURL},
		{name: "forged marker", pgdata: forged, serverDataDir: forged, dbURL: benchURL},
		{name: "relative pgdata", pgdata: "data", serverDataDir: "data", dbURL: benchURL},
		{name: "server runs elsewhere", pgdata: marked, serverDataDir: unmarked, dbURL: benchURL},
		{name: "server data directory unknown", pgdata: marked, serverDataDir: "", dbURL: benchURL},
		{name: "the test database", pgdata: marked, serverDataDir: marked, dbURL: testURL},
	}
	for _, c := range refused {
		if err := validateColdBenchTarget(c.pgdata, c.serverDataDir, c.dbURL, []string{testURL}); err == nil {
			t.Errorf("%s: accepted", c.name)
		}
	}

	var ran [][]string
	run := func(_ context.Context, name string, args ...string) error {
		ran = append(ran, append([]string{name}, args...))
		return nil
	}
	for _, pgdata := range []string{unmarked, forged, "data"} {
		if err := (coldBenchServer{pgdata: pgdata, run: run}).restart(context.Background()); err == nil {
			t.Errorf("restarting %q: accepted", pgdata)
		}
	}
	if len(ran) != 0 {
		t.Fatalf("restarted a cluster without the marker: %v", ran)
	}
	if err := (coldBenchServer{pgdata: marked, pgCtl: "/usr/lib/postgresql/16/bin/pg_ctl", runAs: "postgres", run: run}).restart(context.Background()); err != nil {
		t.Fatalf("restarting the marked cluster: %v", err)
	}
	want := []string{"runuser", "-u", "postgres", "--", "/usr/lib/postgresql/16/bin/pg_ctl",
		"-D", marked, "-l", filepath.Join(marked, "cold-bench.log"), "-m", "fast", "-w", "restart"}
	if len(ran) != 1 || !slices.Equal(ran[0], want) {
		t.Fatalf("ran %v, want %v", ran, want)
	}
}

// TestRecordingQuery_ColdCacheBenchmark は、専用の PostgreSQL を再起動した直後のホームの録画の取得を測る（測定のみ）。
// scripts/cold-bench.sh が使い捨てのクラスタを作って環境変数を渡す。再起動は共有バッファを空にするが、
// OS のページキャッシュは残る。ここで測る「冷えた」は共有バッファが空の状態で、ディスクからの物理的な読み込みではない。
// 読み込みがどちらから来たかは、track_io_timing の読み込み時間で見分ける。実時間は判定に使わない。
func TestRecordingQuery_ColdCacheBenchmark(t *testing.T) {
	t.Parallel()
	databaseURL := os.Getenv(coldBenchDatabaseURL)
	pgdata := os.Getenv(coldBenchPGData)
	if databaseURL == "" || pgdata == "" {
		t.Skip(coldBenchDatabaseURL + " and " + coldBenchPGData + " not set (run scripts/cold-bench.sh)")
	}
	ctx := context.Background()
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parsing %s: %v", coldBenchDatabaseURL, err)
	}
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connecting the cold-cache database: %v", err)
	}
	var serverDataDir string
	if err := pool.QueryRow(ctx, "SHOW data_directory").Scan(&serverDataDir); err != nil {
		pool.Close()
		t.Fatalf("reading the data directory of the server: %v", err)
	}
	pool.Close()
	shared := []string{os.Getenv("ROKUBAN_TEST_DATABASE_URL"), os.Getenv(shelfBenchmarkDatabaseURL)}
	if err := validateColdBenchTarget(pgdata, serverDataDir, databaseURL, shared); err != nil {
		t.Fatalf("refusing to initialize or restart: %v", err)
	}
	if err := db.MigrateUp(ctx, databaseURL); err != nil {
		t.Fatalf("migrating the cold-cache database: %v", err)
	}
	server := coldBenchServer{pgdata: pgdata, pgCtl: os.Getenv(coldBenchPGCtl), runAs: os.Getenv(coldBenchRunAs), run: runColdBenchCommand}
	h := coldBenchHarness{cfg: cfg, restart: server.restart}

	pool, err = pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connecting the cold-cache database: %v", err)
	}
	logColdBenchEnvironment(t, ctx, pool)
	pool.Close()

	for _, history := range []int{17_630, 73_000} {
		for _, rate := range []float64{0, 0.0001} {
			spec := recordingDistributionSpec{history: history, failRate: rate, inProgress: 0, seed: 2646}
			t.Run(fmt.Sprintf("history_%d_fail_%g%%", history, rate*100), func(t *testing.T) {
				pool, err := pgxpool.NewWithConfig(ctx, cfg)
				if err != nil {
					t.Fatalf("connecting the cold-cache database: %v", err)
				}
				rows := generateRecordingDistribution(spec)
				loadRecordingDistribution(t, pool, rows)
				seedColdBenchJoins(t, pool)
				logColdBenchSizes(t, ctx, pool)
				pool.Close()

				result := measureColdBench(t, ctx, h, rows, coldBenchTrials, true)
				for _, req := range coldBenchRequests() {
					logColdFetches(t, req.name+" after restart", len(req.expected(rows)), result.fetches[req.name], result.queries[req.name], result.explains[req.name])
					logColdFetches(t, req.name+" new connection", len(req.expected(rows)), result.freshFetches[req.name], result.freshQueries[req.name], result.freshExplains[req.name])
				}
				for _, group := range coldBenchParallelGroups {
					var first, again []time.Duration
					for _, pair := range result.parallel[group.name] {
						first = append(first, pair[0])
						again = append(again, pair[1])
					}
					t.Logf("%s (%s): first %s; refetch %s", group.name, strings.Join(group.requests, ", "),
						formatDurations(first), formatDurations(again))
				}
			})
		}
	}
}

// logColdFetches は、1 本の要求の初回と再取得の実時間、文だけを送ったときの 1 回目と 2 回目の実時間、
// EXPLAIN の 1 回目と 2 回目のブロック数と時間を出す。
func logColdFetches(t *testing.T, name string, matched int, fetches []coldFetch, queries [][2]time.Duration, explains [][2]coldExplain) {
	t.Helper()
	var first, again, queryFirst, queryAgain []time.Duration
	for _, fetch := range fetches {
		first = append(first, fetch.first)
		again = append(again, fetch.again)
	}
	for _, pair := range queries {
		queryFirst = append(queryFirst, pair[0])
		queryAgain = append(queryAgain, pair[1])
	}
	t.Logf("%s: %d returned; HTTP first %s; refetch %s; SQL only first %s; again %s", name, matched,
		formatDurations(first), formatDurations(again), formatDurations(queryFirst), formatDurations(queryAgain))
	for i, label := range []string{"first", "again"} {
		var planning, execution, ioRead []time.Duration
		var planRead, planHit, execRead, execHit, rowsRead []int64
		for _, pair := range explains {
			e := pair[i]
			planning = append(planning, e.planning)
			execution = append(execution, e.execution)
			ioRead = append(ioRead, e.ioRead)
			planRead = append(planRead, e.planRead)
			planHit = append(planHit, e.planHit)
			execRead = append(execRead, e.execRead)
			execHit = append(execHit, e.execHit)
			rowsRead = append(rowsRead, e.scan.rowsRead)
		}
		t.Logf("%s EXPLAIN %s: planning %s, blocks read %s hit %s; execution %s, blocks read %s hit %s, I/O read %s; recordings rows read %s",
			name, label, formatDurations(planning), formatCounts(planRead), formatCounts(planHit),
			formatDurations(execution), formatCounts(execRead), formatCounts(execHit), formatDurations(ioRead), formatCounts(rowsRead))
	}
}

// formatDurations は、中央値と最大値を出す。
func formatDurations(samples []time.Duration) string {
	sorted := slices.Clone(samples)
	slices.Sort(sorted)
	return fmt.Sprintf("median %v max %v", sorted[len(sorted)/2].Round(time.Microsecond), sorted[len(sorted)-1].Round(time.Microsecond))
}

// formatCounts は、中央値と最大値を出す。
func formatCounts(samples []int64) string {
	sorted := slices.Clone(samples)
	slices.Sort(sorted)
	return fmt.Sprintf("%d/%d", sorted[len(sorted)/2], sorted[len(sorted)-1])
}

// logColdBenchEnvironment は、DB の版・共有バッファ・track_io_timing・機械のメモリ・録画の表の索引を出す。
func logColdBenchEnvironment(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	var version, sharedBuffers, ioTiming, indexes string
	if err := pool.QueryRow(ctx, `
SELECT current_setting('server_version'), current_setting('shared_buffers'), current_setting('track_io_timing'),
       (SELECT string_agg(indexname, ', ' ORDER BY indexname) FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'recordings')`).
		Scan(&version, &sharedBuffers, &ioTiming, &indexes); err != nil {
		t.Fatalf("reading the server settings: %v", err)
	}
	memory := "unknown"
	if meminfo, err := os.ReadFile("/proc/meminfo"); err == nil {
		memory, _, _ = strings.Cut(string(meminfo), "\n")
	}
	t.Logf("PostgreSQL %s; shared_buffers %s; track_io_timing %s; %s; indexes of recordings: %s",
		version, sharedBuffers, ioTiming, memory, indexes)
}

// logColdBenchSizes は、DB と録画の表、結ぶ表の大きさを出す。
func logColdBenchSizes(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	var database, table, indexes, joined string
	if err := pool.QueryRow(ctx, `
SELECT pg_size_pretty(pg_database_size(current_database())),
       pg_size_pretty(pg_table_size('recordings')),
       pg_size_pretty(pg_indexes_size('recordings')),
       pg_size_pretty(sum(pg_total_relation_size(c.oid)))
FROM pg_class c
WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND c.relname <> 'recordings'`).
		Scan(&database, &table, &indexes, &joined); err != nil {
		t.Fatalf("reading the sizes: %v", err)
	}
	t.Logf("database %s; recordings table %s, indexes %s; other tables with indexes %s", database, table, indexes, joined)
}
