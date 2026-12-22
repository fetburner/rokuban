//go:build conformance

// ci-extra-deps: ./cmd/rokuban

package restart

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/mediapath"
)

// rokubanResult は、mirakc が起き直した後に Rokuban の record_sweep と ingest が
// その record をどう扱ったかの観測である。
type rokubanResult struct {
	// Status は recordings 行の状態。行が無ければ "行なし"。
	Status string
	// OriginalBytes は commit された原本の大きさ。原本が無ければ -1。
	OriginalBytes int64
	// IngestTimedOut は、ingest の 1 回分が ingestRunLimit のうちに終わらなかった回数。
	IngestTimedOut int
}

// ingestRunLimit は ingest の 1 回分（--once）を待つ上限。終わらなければ打ち切って数える。
const ingestRunLimit = 45 * time.Second

// rokubanMu は Rokuban の実プロセスを 1 つずつ動かす。どれも同じ HTTP ポートを開くので、
// 並行に起こすと後のプロセスが起動に失敗する。
var rokubanMu sync.Mutex

var (
	binaryOnce sync.Once
	binaryPath string
	binaryErr  error
)

// rokubanBinary は rokuban の実バイナリを 1 回だけ組む。
func rokubanBinary(t *testing.T) string {
	t.Helper()
	binaryOnce.Do(func() {
		dir, err := os.MkdirTemp("", "rokuban-restart-")
		if err != nil {
			binaryErr = err
			return
		}
		binaryPath = filepath.Join(dir, "rokuban")
		cmd := exec.Command("go", "build", "-o", binaryPath, "./cmd/rokuban")
		cmd.Dir = repoRoot()
		if out, err := cmd.CombinedOutput(); err != nil {
			binaryErr = fmt.Errorf("go build: %w\n%s", err, out)
		}
	})
	if binaryErr != nil {
		t.Fatalf("building rokuban: %v", binaryErr)
	}
	return binaryPath
}

func repoRoot() string {
	dir, _ := os.Getwd()
	for dir != "/" {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		dir = filepath.Dir(dir)
	}
	return "."
}

// observeWithRokuban は、専用の DB を作り、record_sweep を 1 回と ingest を数回だけ回して、
// recordings 行と原本を読む。ROKUBAN_CONFORMANCE_TEST_DATABASE_URL が無ければ ok=false。
func observeWithRokuban(t *testing.T, dir, mirakcURL, caseName string) (rokubanResult, bool) {
	t.Helper()
	baseURL := os.Getenv("ROKUBAN_CONFORMANCE_TEST_DATABASE_URL")
	if baseURL == "" {
		return rokubanResult{}, false
	}
	ctx := context.Background()
	dbName := "restart_" + strings.ReplaceAll(caseName, "-", "_")
	dbURL := createDatabase(t, ctx, baseURL, dbName)
	u, err := url.Parse(dbURL)
	if err != nil {
		t.Fatalf("parsing database URL: %v", err)
	}
	password, _ := u.User.Password()
	if password == "" {
		password = "test"
	}
	port := u.Port()
	if port == "" {
		port = "5432"
	}

	mediaDir := filepath.Join(dir, "media")
	scratchDir := filepath.Join(dir, "scratch")
	for _, d := range []string{mediaDir, scratchDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	if err := mediapath.WriteStoreMarker(mediaDir, "conformance"); err != nil {
		t.Fatalf("writing media store marker: %v", err)
	}
	configPath := filepath.Join(dir, "rokuban.yml")
	config := fmt.Sprintf(`db:
  host: %s
  port: %s
  user: %s
  password: %s
  database: %s
  sslmode: disable
storage:
  media_dir: %s
  scratch_dir: %s
  stores:
    conformance: { kind: fs }
  originals:
    - store: conformance
  derived: conformance
mirakcs:
  - site: default
    url: %s
ingest:
  concurrency: 1
  stall_timeout: 30s
worker:
  periodic_jobs: false
`, strconv.Quote(u.Hostname()), port, strconv.Quote(u.User.Username()), strconv.Quote(password),
		strconv.Quote(dbName), strconv.Quote(mediaDir), strconv.Quote(scratchDir), strconv.Quote(mirakcURL))
	if err := os.WriteFile(configPath, []byte(config), 0o600); err != nil {
		t.Fatalf("writing config: %v", err)
	}
	t.Logf("PHASE %s rokuban binary wait", caseName)
	bin := rokubanBinary(t)
	t.Logf("PHASE %s rokuban binary ready", caseName)
	result := rokubanResult{Status: "行なし", OriginalBytes: -1}
	// run は rokuban を 1 回動かし、limit のうちに終わらなければ打ち切って false を返す。
	run := func(limit time.Duration, args ...string) bool {
		rctx, cancel := context.WithTimeout(ctx, limit)
		defer cancel()
		cmd := exec.CommandContext(rctx, bin, append([]string{"--config", configPath}, args...)...)
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		t.Logf("PHASE %s rokuban %v begin", caseName, args)
		err := cmd.Run()
		t.Logf("PHASE %s rokuban %v end", caseName, args)
		if rctx.Err() != nil {
			t.Logf("rokuban %v did not finish in %s", args, limit)
			return false
		}
		if err != nil {
			t.Fatalf("rokuban %v: %v\n%s", args, err, out.String())
		}
		return true
	}
	rokubanMu.Lock()
	t.Logf("PHASE %s rokuban lock acquired", caseName)
	run(time.Minute, "migrate", "up")
	run(time.Minute, "enqueue", "record-sweep", "--site", "default")
	run(time.Minute, "server", "--roles", "worker", "--sites", "default", "--queues", "watcher", "--once", "--once-idle-timeout", "5s")
	for range 3 {
		if !run(ingestRunLimit, "server", "--roles", "worker", "--sites", "default", "--queues", "ingest", "--once", "--once-idle-timeout", "5s") {
			// 終わらない取り込みは、次の回も同じ record を待つだけなので打ち切る。
			result.IngestTimedOut++
			break
		}
	}
	rokubanMu.Unlock()

	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connecting to %s: %v", dbName, err)
	}
	defer pool.Close()
	err = pool.QueryRow(ctx, "SELECT status FROM recordings WHERE site = 'default' ORDER BY id LIMIT 1").Scan(&result.Status)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("reading recordings: %v", err)
	}
	var relPath string
	err = pool.QueryRow(ctx, "SELECT c.rel_path FROM media_assets a JOIN media_asset_copies c ON c.media_asset_id = a.id WHERE a.kind = 'original' AND c.state = 'active'").Scan(&relPath)
	switch {
	case err == nil:
		info, err := os.Stat(filepath.Join(mediaDir, filepath.FromSlash(relPath)))
		if err != nil {
			t.Fatalf("stat original: %v", err)
		}
		result.OriginalBytes = info.Size()
	case !errors.Is(err, pgx.ErrNoRows):
		t.Fatalf("reading originals: %v", err)
	}
	return result, true
}

// createDatabase は baseURL のサーバーに name の DB を作り直し、その接続 URL を返す。
func createDatabase(t *testing.T, ctx context.Context, baseURL, name string) string {
	t.Helper()
	conn, err := pgx.Connect(ctx, baseURL)
	if err != nil {
		t.Fatalf("connecting to %s: %v", baseURL, err)
	}
	defer func() { _ = conn.Close(ctx) }()
	ident := pgx.Identifier{name}.Sanitize()
	if _, err := conn.Exec(ctx, "DROP DATABASE IF EXISTS "+ident); err != nil {
		t.Fatalf("dropping %s: %v", name, err)
	}
	if _, err := conn.Exec(ctx, "CREATE DATABASE "+ident); err != nil {
		t.Fatalf("creating %s: %v", name, err)
	}
	t.Cleanup(func() {
		c, err := pgx.Connect(context.Background(), baseURL)
		if err != nil {
			return
		}
		defer func() { _ = c.Close(context.Background()) }()
		_, _ = c.Exec(context.Background(), "DROP DATABASE IF EXISTS "+ident+" WITH (FORCE)")
	})
	u, err := url.Parse(baseURL)
	if err != nil {
		t.Fatalf("parsing %s: %v", baseURL, err)
	}
	u.Path = "/" + name
	return u.String()
}
