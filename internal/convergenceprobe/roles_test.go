package convergenceprobe_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// API の負荷、DB の輻輳、CPU とディスクの競合を 1 つずつ掛け、予約の反映と取り込みが
// 遅れるかを測る。負荷どうしが混ざらないように、これらは t.Parallel を呼ばない。
const (
	rolesTrials     = 8
	rolesRecordSize = 48 << 20
	starveLimit     = 5 * time.Minute
)

// loadStats は負荷として送った API 要求の時間を持つ。
type loadStats struct {
	mu        sync.Mutex
	latencies []time.Duration
	errors    int
}

func (l *loadStats) add(d time.Duration, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.latencies = append(l.latencies, d)
	if !ok {
		l.errors++
	}
}

func (l *loadStats) summary(t *testing.T, name string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.latencies) == 0 {
		return
	}
	slices.Sort(l.latencies)
	at := func(q float64) float64 { return l.latencies[int(q*float64(len(l.latencies)-1))].Seconds() }
	t.Logf("PROBE-API %s requests=%d errors=%d p50_s=%.3f p99_s=%.3f max_s=%.3f",
		name, len(l.latencies), l.errors, at(0.5), at(0.99), at(1))
}

// apiLoad は一覧の読み取りを readers 本で送り続ける。writesPerSecond が正なら、意図の
// 書き換えも毎秒その件数で送る。書き換える番組は、測る番組とは別である。
func apiLoad(ctx context.Context, wg *sync.WaitGroup, s *stack, stats *loadStats, readers, writesPerSecond int) {
	client := &http.Client{
		Timeout:   30 * time.Second,
		Transport: &http.Transport{MaxIdleConnsPerHost: readers + 1},
	}
	now := time.Now().UTC()
	paths := []string{
		fmt.Sprintf("/api/sites/%s/programs?start=%s&end=%s", site,
			now.Format(time.RFC3339), now.Add(7*24*time.Hour).Format(time.RFC3339)),
		"/api/recordings",
		"/api/reservations",
	}
	send := func(method, path, body string) {
		req, err := http.NewRequestWithContext(ctx, method, "http://"+s.api+path, strings.NewReader(body))
		if err != nil {
			return
		}
		req.Header.Set("Content-Type", "application/json")
		started := time.Now()
		resp, err := client.Do(req)
		ok := false
		if err == nil {
			_, err = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			ok = err == nil && resp.StatusCode < 300
		}
		if ctx.Err() == nil {
			stats.add(time.Since(started), ok)
		}
	}
	for r := range readers {
		wg.Go(func() {
			for i := r; ctx.Err() == nil; i++ {
				send(http.MethodGet, paths[i%len(paths)], "")
			}
		})
	}
	if writesPerSecond <= 0 {
		return
	}
	wg.Go(func() {
		tick := time.NewTicker(time.Second / time.Duration(writesPerSecond))
		defer tick.Stop()
		for i := 0; ; i++ {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
			action := "record"
			if (i/100)%2 == 1 {
				action = "skip"
			}
			send(http.MethodPut,
				fmt.Sprintf("/api/sites/%s/programs/%d/intent", site, programID(200+i%100)),
				fmt.Sprintf(`{"action":%q}`, action))
		}
	})
}

// cpuLoad は ffmpeg の映像エンコードを n 本走らせる。
func cpuLoad(t *testing.T, ctx context.Context, wg *sync.WaitGroup, n int) {
	t.Helper()
	for range n {
		cmd := exec.CommandContext(ctx, "ffmpeg", "-loglevel", "error", "-f", "lavfi",
			"-i", "testsrc2=size=1920x1080:rate=30", "-c:v", "libx264", "-preset", "medium", "-f", "null", "-")
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		wg.Go(func() { _ = cmd.Wait() })
	}
}

// ioLoad は録画と同じファイルシステムへの同期書き込みを n 本走らせ続ける。
func ioLoad(t *testing.T, ctx context.Context, wg *sync.WaitGroup, n int) {
	t.Helper()
	dir := t.TempDir()
	for i := range n {
		out := filepath.Join(dir, fmt.Sprint(i))
		wg.Go(func() {
			for ctx.Err() == nil {
				_ = exec.CommandContext(ctx, "dd", "if=/dev/zero", "of="+out,
					"bs=1M", "count=512", "conv=fdatasync", "status=none").Run()
				_ = os.Remove(out)
			}
		})
	}
}

// queryLoad は同じ PostgreSQL に CPU を使うクエリを n 本流し続ける。
func queryLoad(t *testing.T, ctx context.Context, wg *sync.WaitGroup, s *stack, n int) {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(s.dbURL)
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = int32(n)
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	for range n {
		wg.Go(func() {
			for ctx.Err() == nil {
				_, _ = pool.Exec(ctx, `SELECT sum(i) FROM generate_series(1, 5000000) AS i`)
			}
		})
	}
}

// splitAPI は一式を api だけのプロセスと残りのロールのプロセスに分けて起動し直す。
// api のプロセスは設定の db.max_conns を持ち、残りのプロセスは持たない。
func splitAPI(t *testing.T, s *stack) {
	t.Helper()
	s.kill()
	config, err := os.ReadFile(s.cfg)
	if err != nil {
		t.Fatal(err)
	}
	others := s.cfg + ".worker"
	listen := freeAddr(t)
	workerConfig := strings.Replace(string(config), fmt.Sprintf("listen: %q", s.api), fmt.Sprintf("listen: %q", listen), 1)
	var kept []string
	for line := range strings.SplitSeq(workerConfig, "\n") {
		if !strings.Contains(line, "max_conns") {
			kept = append(kept, line)
		}
	}
	if err := os.WriteFile(others, []byte(strings.Join(kept, "\n")), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"server", "--roles", "api", "--config", s.cfg},
		{"server", "--roles", "worker,watcher,notifier", "--config", others},
	} {
		cmd := exec.Command(filepath.Join(s.bin, "rokuban"), args...)
		cmd.Stdout, cmd.Stderr = s.log, s.log
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	}
	s.waitAPI(t)
	time.Sleep(10 * time.Second)
}

type rolesCase struct {
	name     string
	dbConfig string
	split    bool
	readers  int
	writes   int // 意図の書き換えの毎秒の件数
	encoders int
	disk     int // ディスクへの同期書き込みの本数
	queries  int
	dbDelay  time.Duration
	// starves は、予約が収束しないことがある条件。2 件だけ測り、starveLimit で打ち切って
	// 失敗にはしない。
	starves bool
}

func (c rolesCase) run(t *testing.T) {
	name := "roles-" + c.name
	s := newSitedStack(t, name, 0, c.dbConfig)
	s.recordSize = rolesRecordSize
	if c.split {
		splitAPI(t, s)
	}
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	stop := sync.OnceFunc(func() { cancel(); wg.Wait() })
	t.Cleanup(stop)

	stats := &loadStats{}
	s.db.delay.Store(int64(c.dbDelay))
	apiLoad(ctx, &wg, s, stats, c.readers, c.writes)
	cpuLoad(t, ctx, &wg, c.encoders)
	ioLoad(t, ctx, &wg, c.disk)
	if c.queries > 0 {
		queryLoad(t, ctx, &wg, s, c.queries)
	}
	time.Sleep(5 * time.Second)

	reflected := &series{name: name + "/reservation-mirakc", target: targetReflected}
	reservation := &series{name: name + "/reservation", target: targetSteadyReservation}
	ingest := &series{name: name + "/ingest", target: targetSteady}
	trials := rolesTrials
	if c.starves {
		trials = 2
	}
	for i := range trials {
		jitter()
		origin := time.Now()
		s.reserve(t, 20+i)
		if c.starves {
			out, ok := poll(origin, starveLimit, func() bool { return s.query(t, sqlReserved, programID(20+i)) })
			t.Logf("PROBE %s/reservation trial=%d converged=%t", name, i+1, ok)
			reservation.add(t, out)
		} else {
			reflected.add(t, s.observeMirakc(t, origin, 20+i))
			reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20+i)))
		}
		origin = time.Now()
		s.finishRecord(t, 100+i)
		ingest.add(t, s.observe(t, origin, targetHardKill, sqlIngestedOn, site, mockServiceID, 100+i))
		s.verifyOriginal(t, 100+i)
	}
	s.db.delay.Store(0)
	stop()
	reflected.summary(t)
	reservation.summary(t)
	ingest.summary(t)
	stats.summary(t, name)
	logged, err := os.ReadFile(s.log.Name())
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("PROBE-RULER %s complete=%d failed=%d", name,
		bytes.Count(logged, []byte("ruler: pass complete")), bytes.Count(logged, []byte("ruler: pass failed for site")))
}

func TestProbeRoles(t *testing.T) {
	requireProbe(t)
	const tight = "  max_conns: 8\n"
	for _, c := range []rolesCase{
		{name: "baseline", readers: 1},
		{name: "api-64", readers: 64},
		{name: "api-512", readers: 512},
		{name: "tight-pool", dbConfig: tight, readers: 64},
		{name: "tight-pool-split", dbConfig: tight, split: true, readers: 64},
		{name: "writes-1", readers: 1, writes: 1},
		{name: "writes-10", readers: 1, writes: 10},
		// ruler のパスが書き換えの間隔より長くなると、版の不一致で失敗し続ける。
		{name: "writes-10-api-64", readers: 64, writes: 10, starves: true},
		{name: "db-delay-5ms", readers: 1, dbDelay: 5 * time.Millisecond},
		{name: "db-delay-50ms", readers: 1, dbDelay: 50 * time.Millisecond},
		{name: "db-cpu", readers: 1, queries: 16},
		{name: "cpu", readers: 1, encoders: 8},
		{name: "io", readers: 1, disk: 4},
		{name: "mixed", readers: 64, writes: 1, encoders: 4, disk: 2, queries: 8, dbDelay: 5 * time.Millisecond, starves: true},
	} {
		t.Run(c.name, c.run)
	}
}
