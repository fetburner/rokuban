// ci-extra-deps: ./cmd/rokuban
// ci-extra-deps: ./deploy/k8s/e2e/mirakcmock

// Package convergenceprobe_test は、予約の反映と録画の取り込みが、障害や再起動のあと
// どれだけの時間で収束するかを実バイナリで測る。
//
// 実物の `rokuban server --all` と Postgres を、mirakc の代わりに
// deploy/k8s/e2e/mirakcmock に繋ぐ。mirakc と DB の手前には、切断と無応答を起こせる
// 中継を挟む。測定は長いので、ROKUBAN_PROBE_CONVERGENCE=1 のときだけ走る。
//
//	ROKUBAN_PROBE_CONVERGENCE=1 ROKUBAN_TEST_DATABASE_URL=postgres://... \
//	  go test -count=1 ./internal/convergenceprobe -run Probe -v -timeout 90m
//
// 測る対象は go test が別にビルドするので、-count=1 で結果のキャッシュを使わない。
//
// 出力の PROBE 行は、起点（操作・復旧・起動の直前）から「最後に未確定を見た時刻」と
// 「最初に確定を見た時刻」の秒を持つ。目標を last_negative が超えたら超過、目標が
// 2 つの間に入れば判定不能と数える。
package convergenceprobe_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/testutil"
)

const (
	probeEnv = "ROKUBAN_PROBE_CONVERGENCE"

	site          = "default"
	mockNetworkID = 32736
	mockServiceID = 1024
	mockServices  = 2 // mirakcmock の既定
	mockPrograms  = 300

	pollInterval = 100 * time.Millisecond
	outage       = 90 * time.Second
	recordBytes  = 8 << 20
)

// 目標案。超過と判定不能の件数を、この値に対して数える。
const (
	// 予約の DB への確定は次の定期パス（30 秒間隔）の観測なので、周期に余裕を足す。
	targetSteadyReservation = 45 * time.Second
	targetSteady            = 30 * time.Second
	targetRecovered         = 90 * time.Second
	targetHardKill          = 15 * time.Minute
)

func requireProbe(t *testing.T) {
	t.Helper()
	if os.Getenv(probeEnv) != "1" {
		t.Skip(probeEnv + "=1 のときだけ走る")
	}
}

var binaries struct {
	once sync.Once
	dir  string
	err  error
}

func buildBinaries(t *testing.T) string {
	t.Helper()
	binaries.once.Do(func() {
		binaries.dir, binaries.err = os.MkdirTemp("", "convergenceprobe-bin")
		if binaries.err != nil {
			return
		}
		for _, pkg := range []string{"../../cmd/rokuban", "../../deploy/k8s/e2e/mirakcmock"} {
			out, err := exec.Command("go", "build", "-o", binaries.dir+string(os.PathSeparator), pkg).CombinedOutput()
			if err != nil {
				binaries.err = fmt.Errorf("go build %s: %w\n%s", pkg, err, out)
				return
			}
		}
	})
	if binaries.err != nil {
		t.Fatal(binaries.err)
	}
	return binaries.dir
}

// nextPort は待ち受けに使うポートの連番。中継は同じポートを閉じて開き直すので、
// その間に別の接続に取られないよう、OS が自動で割り当てる範囲の外から選ぶ。
var nextPort atomic.Int32

func init() { nextPort.Store(20000 + rand.Int32N(10000)) }

func freeAddr(t *testing.T) string {
	t.Helper()
	for range 100 {
		addr := fmt.Sprintf("127.0.0.1:%d", nextPort.Add(1))
		l, err := net.Listen("tcp", addr)
		if err != nil {
			continue
		}
		_ = l.Close()
		return addr
	}
	t.Fatal("空いているポートが無い")
	return ""
}

// --- mirakc の手前の中継 ---

type httpFault struct {
	addr string

	mu      sync.Mutex
	srv     *http.Server
	proxy   *httputil.ReverseProxy
	hang    func(*http.Request) bool
	release chan struct{}
	held    map[string]int // 止めている要求の数（パスごと）
}

func newHTTPFault(t *testing.T, backend string) *httpFault {
	t.Helper()
	u, err := url.Parse("http://" + backend)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(u)
	proxy.FlushInterval = -1
	proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, _ error) {
		w.WriteHeader(http.StatusBadGateway)
	}
	f := &httpFault{addr: freeAddr(t), proxy: proxy, release: make(chan struct{}), held: map[string]int{}}
	f.listen(t)
	t.Cleanup(f.down)
	return f
}

func (f *httpFault) listen(t *testing.T) {
	t.Helper()
	l, err := net.Listen("tcp", f.addr)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		hang, release := f.hang, f.release
		f.mu.Unlock()
		if hang != nil && hang(r) {
			f.hold(r.URL.Path, 1)
			defer f.hold(r.URL.Path, -1)
			select {
			case <-r.Context().Done():
			case <-release:
			}
			panic(http.ErrAbortHandler)
		}
		f.proxy.ServeHTTP(w, r)
	})}
	f.mu.Lock()
	f.srv = srv
	f.mu.Unlock()
	go func() { _ = srv.Serve(l) }()
}

func (f *httpFault) hold(path string, delta int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.held[path] += delta
}

// holding は、パスが suffix で終わる要求を何本止めているかを返す。
func (f *httpFault) holding(suffix string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for path, held := range f.held {
		if strings.HasSuffix(path, suffix) {
			n += held
		}
	}
	return n
}

// down は待ち受けと開いている接続を閉じる（接続拒否になる）。
func (f *httpFault) down() {
	f.mu.Lock()
	srv := f.srv
	f.srv = nil
	f.mu.Unlock()
	if srv != nil {
		_ = srv.Close()
	}
}

// hangOn は match する要求に応答しない（match が nil なら全部）。開いている接続は切る。
func (f *httpFault) hangOn(t *testing.T, match func(*http.Request) bool) {
	t.Helper()
	if match == nil {
		match = func(*http.Request) bool { return true }
	}
	f.down()
	f.mu.Lock()
	f.hang = match
	f.mu.Unlock()
	f.listen(t)
}

// restore は素通しに戻す。止めていた要求は切る。
func (f *httpFault) restore(t *testing.T) {
	t.Helper()
	f.down()
	f.mu.Lock()
	f.hang = nil
	close(f.release)
	f.release = make(chan struct{})
	f.mu.Unlock()
	f.listen(t)
}

// --- DB の手前の中継 ---

type tcpFault struct {
	addr, backend string

	mu    sync.Mutex
	l     net.Listener
	conns map[net.Conn]struct{}

	delay atomic.Int64 // 読んだ塊ごとに、送る前に待つ時間（ナノ秒）
}

// relay は src を dst へ流し、終わったら dst を閉じる。
func (f *tcpFault) relay(dst, src net.Conn) {
	defer func() { _ = dst.Close() }()
	buf := make([]byte, 64<<10)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			time.Sleep(time.Duration(f.delay.Load()))
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func newTCPFault(t *testing.T, backend string) *tcpFault {
	t.Helper()
	f := &tcpFault{addr: freeAddr(t), backend: backend, conns: map[net.Conn]struct{}{}}
	f.up(t)
	t.Cleanup(f.down)
	return f
}

func (f *tcpFault) up(t *testing.T) {
	t.Helper()
	l, err := net.Listen("tcp", f.addr)
	if err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.l = l
	f.mu.Unlock()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			b, err := net.Dial("tcp", f.backend)
			if err != nil {
				_ = c.Close()
				continue
			}
			f.mu.Lock()
			f.conns[c], f.conns[b] = struct{}{}, struct{}{}
			f.mu.Unlock()
			go f.relay(b, c)
			go f.relay(c, b)
		}
	}()
}

func (f *tcpFault) down() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.l != nil {
		_ = f.l.Close()
		f.l = nil
	}
	for c := range f.conns {
		_ = c.Close()
	}
	f.conns = map[net.Conn]struct{}{}
}

// --- 一式 ---

type stack struct {
	bin, cfg, api, mock string
	log                 *os.File
	pool                *pgxpool.Pool // 中継を通らない観測用の接続
	mirakc              *httpFault
	db                  *tcpFault

	// 2 サイトの一式だけが持つ、もう 1 つの site の mirakc モックと中継。
	peerMock string
	peer     *httpFault
	sites    []string

	dbURL      string // 中継を通らない接続先
	recordSize int    // 置く録画の大きさ

	proc   *exec.Cmd
	exited chan struct{}
}

func newStack(t *testing.T, name string) *stack {
	t.Helper()
	return newSitedStack(t, name, 0, "")
}

// newSitedStack は、peerPrograms が正なら 2 つ目の site（peerSite）を持つ一式を起動する。
// dbConfig は設定の db 節に足す行。
func newSitedStack(t *testing.T, name string, peerPrograms int, dbConfig string) *stack {
	t.Helper()
	bin := buildBinaries(t)
	dir := t.TempDir()

	dbURL := testutil.DatabaseURL(t)
	u, err := url.Parse(dbURL)
	if err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.New(context.Background(), dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	logDir := os.Getenv("ROKUBAN_PROBE_LOG_DIR")
	if logDir == "" {
		logDir = dir
	}
	logFile, err := os.Create(filepath.Join(logDir, name+".log"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = logFile.Close() })

	s := &stack{bin: bin, log: logFile, pool: pool, mock: freeAddr(t), dbURL: dbURL, recordSize: recordBytes}

	startMock(t, bin, s.mock, mockPrograms)

	dbHost := u.Host
	if u.Port() == "" {
		dbHost = net.JoinHostPort(u.Hostname(), "5432")
	}
	s.db = newTCPFault(t, dbHost)
	s.mirakc = newHTTPFault(t, s.mock)
	peerEntry, wantPrograms := "", mockPrograms*mockServices
	if peerPrograms > 0 {
		s.peerMock = freeAddr(t)
		startMock(t, bin, s.peerMock, peerPrograms)
		s.peer = newHTTPFault(t, s.peerMock)
		s.sites = []string{site, peerSite}
		peerEntry = fmt.Sprintf("  - site: %s\n    url: http://%s\n", peerSite, s.peer.addr)
		wantPrograms += peerPrograms * mockServices
	}

	password, _ := u.User.Password()
	proxyHost, proxyPort, err := net.SplitHostPort(s.db.addr)
	if err != nil {
		t.Fatal(err)
	}
	s.api = freeAddr(t)
	s.cfg = filepath.Join(dir, "config.yml")
	cfg := fmt.Sprintf(`server:
  listen: %q
  allowed_hosts: []
db:
  host: %s
  port: %s
  user: %q
  password: %q
  database: %q
  sslmode: disable
%smirakcs:
  - site: %s
    url: http://%s
%sstorage:
  media_dir: %q
  stores:
    main: { kind: fs }
  originals:
    - store: main
  derived: main
  scratch_dir: %q
ingest:
  concurrency: 2
`, s.api, proxyHost, proxyPort, u.User.Username(), password, strings.TrimPrefix(u.Path, "/"), dbConfig,
		site, s.mirakc.addr, peerEntry, filepath.Join(dir, "media"), filepath.Join(dir, "scratch"))
	for _, d := range []string{"media", "scratch"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(s.cfg, []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	s.cli(t, "storage", "adopt", "main")

	t.Cleanup(s.kill)
	s.start(t)
	s.waitFor(t, "EPG の射影", func() bool {
		return s.query(t, `SELECT count(*) >= $1 FROM epg_programs`, wantPrograms)
	})
	// 起動直後の定期パスが終わるのを待ってから測る。
	time.Sleep(5 * time.Second)
	return s
}

func (s *stack) cli(t *testing.T, args ...string) {
	t.Helper()
	out, err := exec.Command(filepath.Join(s.bin, "rokuban"), append(args, "--config", s.cfg)...).CombinedOutput()
	if err != nil {
		t.Fatalf("rokuban %v: %v\n%s", args, err, out)
	}
}

// start は `rokuban server --all` を起動する。API が応答するのは待たない。
func (s *stack) start(t *testing.T) {
	t.Helper()
	args := []string{"server", "--all", "--config", s.cfg}
	if len(s.sites) > 0 {
		args = append(args, "--sites", strings.Join(s.sites, ","))
	}
	s.proc = exec.Command(filepath.Join(s.bin, "rokuban"), args...)
	s.proc.Stdout, s.proc.Stderr = s.log, s.log
	if err := s.proc.Start(); err != nil {
		t.Fatal(err)
	}
	s.exited = make(chan struct{})
	go func(cmd *exec.Cmd, done chan struct{}) { _ = cmd.Wait(); close(done) }(s.proc, s.exited)
}

func (s *stack) waitAPI(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(time.Minute)
	for time.Now().Before(deadline) {
		resp, err := http.Get("http://" + s.api + "/healthz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return
			}
		}
		time.Sleep(pollInterval)
	}
	t.Fatal("API が起動しない")
}

func (s *stack) signal(t *testing.T, sig syscall.Signal) {
	t.Helper()
	if err := s.proc.Process.Signal(sig); err != nil {
		t.Fatal(err)
	}
	select {
	case <-s.exited:
	case <-time.After(time.Minute):
		t.Fatalf("%v を送っても終了しない", sig)
	}
}

func (s *stack) kill() {
	if s.proc == nil {
		return
	}
	_ = s.proc.Process.Kill()
	<-s.exited
}

func (s *stack) query(t *testing.T, sql string, args ...any) bool {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var ok bool
	if err := s.pool.QueryRow(ctx, sql, args...).Scan(&ok); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return ok
}

// waitLimit は、故障を起こす前の準備が成立するのを待つ上限。
const waitLimit = time.Minute

func (s *stack) waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(waitLimit)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("%s が %s 以内に成立しない", what, waitLimit)
		}
		time.Sleep(pollInterval)
	}
}

func programID(event int) int64 {
	return (int64(mockNetworkID)*100000+mockServiceID)*100000 + int64(event)
}

// reserve は手動予約の意図を API で保存する。
func (s *stack) reserve(t *testing.T, event int) {
	t.Helper()
	s.putIntent(t, site, event, "record")
}

func (s *stack) putIntent(t *testing.T, siteName string, event int, action string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPut,
		fmt.Sprintf("http://%s/api/sites/%s/programs/%d/intent", s.api, siteName, programID(event)),
		strings.NewReader(fmt.Sprintf(`{"action":%q}`, action)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusNoContent {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("intent: %s %s", resp.Status, body)
	}
}

// tsBody は null パケットだけの TS を返す。録画ごとに中身が変わるように番号を埋める。
func tsBody(seed, size int) []byte {
	body := make([]byte, size/188*188)
	for i := 0; i < len(body); i += 188 {
		copy(body[i:], []byte{0x47, 0x1f, 0xff, 0x10, byte(seed >> 8), byte(seed)})
	}
	return body
}

func startMock(t *testing.T, bin, addr string, programs int) {
	t.Helper()
	mock := exec.Command(filepath.Join(bin, "mirakcmock"), "-listen", addr, "-programs", fmt.Sprint(programs))
	if err := mock.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mock.Process.Kill(); _ = mock.Wait() })
}

// finishRecord は終了済みの録画を mirakc モックに直接置く（中継を通らない）。
func (s *stack) finishRecord(t *testing.T, event int) {
	t.Helper()
	s.finishRecordOn(t, s.mock, event)
}

func (s *stack) finishRecordOn(t *testing.T, mock string, event int) {
	t.Helper()
	resp, err := http.Post(fmt.Sprintf("http://%s/mock/records?programId=%d", mock, programID(event)),
		"video/mp2t", bytes.NewReader(tsBody(event, s.recordSize)))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("mock/records: %s %s", resp.Status, body)
	}
}

const (
	// 予約の確定点は、mirakc で観測した schedule を DB に確定した時点。
	sqlReserved = `SELECT EXISTS (SELECT 1 FROM schedule_sync WHERE site = 'default' AND program_id = $1 AND state = 'scheduled')`
	// 取り込みの確定点は、原本の active なコピーが DB に公開された時点。
	sqlIngested = `SELECT EXISTS (
	  SELECT 1 FROM recordings r
	  JOIN media_assets a ON a.recording_id = r.id AND a.kind = 'original'
	  JOIN media_asset_copies c ON c.media_asset_id = a.id AND c.state = 'active'
	  WHERE r.service_id = $1 AND r.event_id = $2)`
)

func (s *stack) verifyOriginal(t *testing.T, event int) {
	t.Helper()
	want := tsBody(event, s.recordSize)
	sum := sha256.Sum256(want)
	if !s.query(t, `SELECT EXISTS (
	  SELECT 1 FROM recordings r
	  JOIN media_assets a ON a.recording_id = r.id AND a.kind = 'original'
	  WHERE r.service_id = $1 AND r.event_id = $2 AND a.size_bytes = $3 AND (a.sha256 IS NULL OR a.sha256 = $4))`,
		mockServiceID, event, len(want), sum[:]) {
		t.Errorf("event %d: 原本のサイズかハッシュが入力と違う", event)
	}
}

type sample struct {
	lastNegative, firstPositive time.Duration
}

// observe は origin から sql が真になるまでを測る。
func (s *stack) observe(t *testing.T, origin time.Time, limit time.Duration, sql string, args ...any) sample {
	t.Helper()
	return observeFunc(t, origin, limit, fmt.Sprintf("%s %v", sql, args), func() bool { return s.query(t, sql, args...) })
}

// observeMirakc は origin から mirakc モックに録画予約が届くまでを測る（中継を通らない）。
func (s *stack) observeMirakc(t *testing.T, origin time.Time, event int) sample {
	t.Helper()
	u := fmt.Sprintf("http://%s/api/recording/schedules/%d", s.mock, programID(event))
	return observeFunc(t, origin, targetHardKill, u, func() bool {
		resp, err := http.Get(u)
		if err != nil {
			t.Errorf("GET %s: %v", u, err)
			return false
		}
		_ = resp.Body.Close()
		return resp.StatusCode == http.StatusOK
	})
}

func observeFunc(t *testing.T, origin time.Time, limit time.Duration, what string, done func() bool) sample {
	t.Helper()
	out, ok := poll(origin, limit, done)
	if !ok {
		t.Errorf("%s 以内に収束しない: %s", limit, what)
	}
	return out
}

// poll は done が真になるか limit を超えるまで見る。超えたら ok は偽で、
// firstPositive は打ち切った時刻になる。
func poll(origin time.Time, limit time.Duration, done func() bool) (out sample, ok bool) {
	for {
		started := time.Since(origin)
		if done() {
			out.firstPositive = time.Since(origin)
			return out, true
		}
		out.lastNegative = started
		if started > limit {
			out.firstPositive = time.Since(origin)
			return out, false
		}
		time.Sleep(pollInterval)
	}
}

type series struct {
	mu      sync.Mutex
	name    string
	target  time.Duration
	samples []sample
}

func (r *series) add(t *testing.T, s sample) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.samples = append(r.samples, s)
	t.Logf("PROBE %s trial=%d last_negative_s=%.3f first_positive_s=%.3f",
		r.name, len(r.samples), s.lastNegative.Seconds(), s.firstPositive.Seconds())
}

func (r *series) summary(t *testing.T) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.samples) == 0 {
		return
	}
	values := make([]float64, len(r.samples))
	over, unknown := 0, 0
	for i, s := range r.samples {
		values[i] = s.firstPositive.Seconds()
		switch {
		case s.lastNegative > r.target:
			over++
		case s.firstPositive > r.target:
			unknown++
		}
	}
	sort.Float64s(values)
	t.Logf("PROBE-SUMMARY %s n=%d min_s=%.3f median_s=%.3f max_s=%.3f target_s=%.0f over=%d unknown=%d",
		r.name, len(values), values[0], (values[(len(values)-1)/2]+values[len(values)/2])/2, values[len(values)-1],
		r.target.Seconds(), over, unknown)
}

// jitter は、試行の起点が定期パスの位相に揃わないようにずらす。
func jitter() { time.Sleep(time.Duration(rand.Int64N(int64(30 * time.Second)))) }

const trials = 5

func TestProbeSteady(t *testing.T) {
	requireProbe(t)
	s := newStack(t, "steady")
	reservation := &series{name: "steady/reservation", target: targetSteadyReservation}
	reflected := &series{name: "steady/reservation-mirakc", target: targetSteady}
	ingest := &series{name: "steady/ingest", target: targetSteady}
	for i := range 2 * trials {
		jitter()
		origin := time.Now()
		s.reserve(t, 20+i)
		reflected.add(t, s.observeMirakc(t, origin, 20+i))
		reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20+i)))
		origin = time.Now()
		s.finishRecord(t, 100+i)
		ingest.add(t, s.observe(t, origin, targetHardKill, sqlIngested, mockServiceID, 100+i))
		s.verifyOriginal(t, 100+i)
	}
	reflected.summary(t)
	reservation.summary(t)
	ingest.summary(t)
}

// outageTrials は mirakc を cut で切り、切れている間に予約と録画の終了を起こして、
// restore からの収束を測る。
func outageTrials(t *testing.T, name string, cut func(*testing.T, *stack)) {
	s := newStack(t, name)
	reservation := &series{name: name + "/reservation", target: targetRecovered}
	ingest := &series{name: name + "/ingest", target: targetRecovered}
	for i := range trials {
		jitter()
		cut(t, s)
		s.reserve(t, 20+i)
		s.finishRecord(t, 100+i)
		time.Sleep(outage)
		if s.query(t, sqlReserved, programID(20+i)) || s.query(t, sqlIngested, mockServiceID, 100+i) {
			t.Fatal("切断中に収束した: 故障が起きていない")
		}
		origin := time.Now()
		s.mirakc.restore(t)
		var wg sync.WaitGroup
		wg.Go(func() { reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20+i))) })
		wg.Go(func() { ingest.add(t, s.observe(t, origin, targetHardKill, sqlIngested, mockServiceID, 100+i)) })
		wg.Wait()
		s.verifyOriginal(t, 100+i)
	}
	reservation.summary(t)
	ingest.summary(t)
}

func TestProbeMirakcRefused(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	outageTrials(t, "mirakc-refused", func(_ *testing.T, s *stack) { s.mirakc.down() })
}

func TestProbeMirakcHang(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	outageTrials(t, "mirakc-hang", func(t *testing.T, s *stack) { s.mirakc.hangOn(t, nil) })
}

func TestProbeDBOutage(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	s := newStack(t, "db-outage")
	reservation := &series{name: "db-outage/reservation", target: targetRecovered}
	ingest := &series{name: "db-outage/ingest", target: targetRecovered}
	for i := range trials {
		jitter()
		// 意図を保存してから反映される前に DB を切る。
		s.mirakc.down()
		s.reserve(t, 20+i)
		time.Sleep(2 * time.Second)
		s.db.down()
		s.mirakc.restore(t)
		s.finishRecord(t, 100+i)
		time.Sleep(outage)
		if s.query(t, sqlReserved, programID(20+i)) || s.query(t, sqlIngested, mockServiceID, 100+i) {
			t.Fatal("切断中に収束した: 故障が起きていない")
		}
		origin := time.Now()
		s.db.up(t)
		var wg sync.WaitGroup
		wg.Go(func() { reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20+i))) })
		wg.Go(func() { ingest.add(t, s.observe(t, origin, targetHardKill, sqlIngested, mockServiceID, 100+i)) })
		wg.Wait()
		s.verifyOriginal(t, 100+i)
	}
	reservation.summary(t)
	ingest.summary(t)
}

// restartTrials は反映前の予約を残してプロセスを sig で止め、止まっている間に録画を
// 終わらせて、起動からの収束を測る。
func restartTrials(t *testing.T, name string, sig syscall.Signal) {
	s := newStack(t, name)
	reservation := &series{name: name + "/reservation", target: targetRecovered}
	ingest := &series{name: name + "/ingest", target: targetRecovered}
	for i := range trials {
		jitter()
		s.mirakc.down()
		s.reserve(t, 20+i)
		time.Sleep(2 * time.Second)
		s.signal(t, sig)
		s.finishRecord(t, 100+i)
		s.mirakc.restore(t)
		origin := time.Now()
		s.start(t)
		var wg sync.WaitGroup
		wg.Go(func() {
			reservation.add(t, s.observe(t, origin, targetHardKill+5*time.Minute, sqlReserved, programID(20+i)))
		})
		wg.Go(func() {
			ingest.add(t, s.observe(t, origin, targetHardKill+5*time.Minute, sqlIngested, mockServiceID, 100+i))
		})
		wg.Wait()
		s.verifyOriginal(t, 100+i)
		s.waitAPI(t)
	}
	reservation.summary(t)
	ingest.summary(t)
}

func TestProbeSIGTERM(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	restartTrials(t, "sigterm", syscall.SIGTERM)
}

func TestProbeSIGKILL(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	restartTrials(t, "sigkill-idle", syscall.SIGKILL)
}

// TestProbeSIGKILLDuringPasses は reconcile_pass と record_sweep の実行中に SIGKILL する。
func TestProbeSIGKILLDuringPasses(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	reservation := &series{name: "sigkill-during-pass/reservation", target: targetRecovered}
	ingest := &series{name: "sigkill-during-pass/ingest", target: targetRecovered}
	t.Run("trials", func(t *testing.T) {
		for n := range trials {
			t.Run(fmt.Sprint(n), func(t *testing.T) {
				t.Parallel()
				name := fmt.Sprintf("sigkill-during-pass-%d", n)
				s := newStack(t, name)
				jitter()
				s.mirakc.hangOn(t, func(r *http.Request) bool {
					return r.Method == http.MethodGet &&
						(r.URL.Path == "/api/recording/schedules" || r.URL.Path == "/api/recording/records")
				})
				s.cli(t, "enqueue", "reconcile-pass")
				s.cli(t, "enqueue", "record-sweep")
				// 2 つのジョブはどちらも schedules の一覧を読むので、2 本止まれば両方が実行中である。
				s.waitFor(t, "reconcile_pass と record_sweep の実行", func() bool {
					return s.mirakc.holding("/api/recording/schedules") >= 2
				})
				s.reserve(t, 20)
				time.Sleep(time.Second)
				s.signal(t, syscall.SIGKILL)
				s.finishRecord(t, 100)
				s.mirakc.restore(t)
				origin := time.Now()
				s.start(t)
				var wg sync.WaitGroup
				wg.Go(func() { reservation.add(t, s.observe(t, origin, 25*time.Minute, sqlReserved, programID(20))) })
				wg.Go(func() { ingest.add(t, s.observe(t, origin, 25*time.Minute, sqlIngested, mockServiceID, 100)) })
				wg.Wait()
				s.verifyOriginal(t, 100)
			})
		}
	})
	reservation.summary(t)
	ingest.summary(t)
}

// TestProbeSIGKILLDuringRuler は ruler_pass の実行中に SIGKILL する。版の行ロックで
// パスを止めておき、起動し直した後の新しい予約が mirakc に届くまでを測る。
func TestProbeSIGKILLDuringRuler(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	reflected := &series{name: "sigkill-during-ruler/reservation-mirakc", target: targetRecovered}
	t.Run("trials", func(t *testing.T) {
		for n := range trials {
			t.Run(fmt.Sprint(n), func(t *testing.T) {
				t.Parallel()
				s := newStack(t, fmt.Sprintf("sigkill-during-ruler-%d", n))
				s.reserve(t, 19)
				s.waitFor(t, "最初の予約", func() bool { return s.query(t, sqlReserved, programID(19)) })
				jitter()
				ctx := context.Background()
				tx, err := s.pool.Begin(ctx)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := tx.Exec(ctx, `SELECT revision FROM ruler_input_revisions WHERE site = $1 FOR UPDATE`, site); err != nil {
					t.Fatal(err)
				}
				s.cli(t, "enqueue", "ruler-pass", "--site", site)
				s.waitFor(t, "ruler_pass の停止", func() bool {
					return s.query(t, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
					  WHERE datname = current_database() AND wait_event_type = 'Lock')`)
				})
				s.signal(t, syscall.SIGKILL)
				_ = tx.Rollback(ctx)
				origin := time.Now()
				s.start(t)
				s.waitAPI(t)
				s.reserve(t, 20)
				reflected.add(t, s.observeMirakc(t, origin, 20))
			})
		}
	})
	reflected.summary(t)
}

// TestProbeSIGKILLInMirakcHang は、mirakc が無応答の間の任意の時刻に SIGKILL する。
// ジョブは手で投入しない。30 秒ごとの定期パスが応答待ちで実行中に残りやすいので、
// ふつうの再起動がどれだけ当たるかも見る。
func TestProbeSIGKILLInMirakcHang(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	reflected := &series{name: "sigkill-in-hang/reservation-mirakc", target: targetRecovered}
	reservation := &series{name: "sigkill-in-hang/reservation", target: targetRecovered}
	t.Run("trials", func(t *testing.T) {
		for n := range trials {
			t.Run(fmt.Sprint(n), func(t *testing.T) {
				t.Parallel()
				s := newStack(t, fmt.Sprintf("sigkill-in-hang-%d", n))
				s.mirakc.hangOn(t, nil)
				time.Sleep(40 * time.Second)
				jitter()
				running := s.mirakc.holding("/api/recording/schedules") > 0
				s.signal(t, syscall.SIGKILL)
				s.mirakc.restore(t)
				origin := time.Now()
				s.start(t)
				s.waitAPI(t)
				s.reserve(t, 20)
				t.Logf("PROBE sigkill-in-hang/%d pass_running_at_kill=%t", n, running)
				reflected.add(t, s.observeMirakc(t, origin, 20))
				reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20)))
			})
		}
	})
	reflected.summary(t)
	reservation.summary(t)
}

// TestProbeSIGKILLDuringIngest は取り込みの転送中に SIGKILL する。
func TestProbeSIGKILLDuringIngest(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	ingest := &series{name: "sigkill-during-ingest/ingest", target: targetHardKill}
	t.Run("trials", func(t *testing.T) {
		for n := range 2 {
			t.Run(fmt.Sprint(n), func(t *testing.T) {
				t.Parallel()
				name := fmt.Sprintf("sigkill-during-ingest-%d", n)
				s := newStack(t, name)
				jitter()
				s.mirakc.hangOn(t, func(r *http.Request) bool {
					return r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/stream")
				})
				s.finishRecord(t, 100)
				// finishRecord は中継を通らず、SSE は中継の掛け直しで切れているので、
				// 掃き出しを投入して取り込みを始めさせる。
				s.cli(t, "enqueue", "record-sweep")
				s.waitFor(t, "ingest の転送", func() bool { return s.mirakc.holding("/stream") > 0 })
				time.Sleep(time.Second)
				s.signal(t, syscall.SIGKILL)
				s.mirakc.restore(t)
				origin := time.Now()
				s.start(t)
				ingest.add(t, s.observe(t, origin, 25*time.Minute, sqlIngested, mockServiceID, 100))
				s.verifyOriginal(t, 100)
			})
		}
	})
	ingest.summary(t)
}

// TestProbeLoad は取り込みの滞留と予約を同時に起こす。
func TestProbeLoad(t *testing.T) {
	requireProbe(t)
	const records, reservations = 40, 20
	s := newStack(t, "load")
	reservation := &series{name: "load/reservation", target: targetSteadyReservation}
	reflected := &series{name: "load/reservation-mirakc", target: targetSteady}
	ingest := &series{name: "load/ingest", target: targetRecovered}

	origin := time.Now()
	for i := range records {
		s.finishRecord(t, 100+i)
	}
	var wg sync.WaitGroup
	for i := range records {
		wg.Go(func() { ingest.add(t, s.observe(t, origin, targetHardKill, sqlIngested, mockServiceID, 100+i)) })
	}
	for i := range reservations {
		start := time.Now()
		s.reserve(t, 20+i)
		wg.Go(func() { reservation.add(t, s.observe(t, start, targetHardKill, sqlReserved, programID(20+i))) })
		wg.Go(func() { reflected.add(t, s.observeMirakc(t, start, 20+i)) })
		time.Sleep(250 * time.Millisecond)
	}
	wg.Wait()
	for i := range records {
		s.verifyOriginal(t, 100+i)
	}
	reflected.summary(t)
	reservation.summary(t)
	ingest.summary(t)
}
