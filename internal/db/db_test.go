package db

import (
	"context"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/fetburner/rokuban/internal/config"
)

// testDatabaseSeq は、テストごとの使い捨て DB の名前を分ける通し番号。
var testDatabaseSeq atomic.Int64

// testDatabaseURL は、このテストだけが使う空の DB を作り、その URL を返す。DB は cleanup で DROP する。
// ROKUBAN_TEST_DATABASE_URL が未設定ならテストを落とす（理由は testutil の envDatabaseURL と同じ）。
//
// internal/testutil はマイグレーション適用済みのデータベースを前提に db パッケージへ
// 依存しており、db パッケージのテストから testutil を使うと循環インポートになる。
// そのためここで独自に用意する。マイグレーション自体を検証するテストなので、testutil の
// ように TRUNCATE では済ませず、各テストが直接 MigrateUp / MigrateDown / MigrateReset を呼ぶ。
// テストごとに DB を分けるので、テストは並行に走れる。
func testDatabaseURL(t *testing.T) string {
	t.Helper()
	base := os.Getenv("ROKUBAN_TEST_DATABASE_URL")
	if base == "" {
		t.Fatal("ROKUBAN_TEST_DATABASE_URL is required (local: postgres://localhost:5432/postgres?sslmode=disable)")
	}
	return createScratchDatabase(t, base, "dbtest_"+strconv.FormatInt(testDatabaseSeq.Add(1), 10), "")
}

// createScratchDatabase は base と同じサーバーに空の使い捨て DB を作り、cleanup で DROP する。
// opts は CREATE DATABASE の末尾へそのまま付ける（テスト内の固定文字列だけを渡す）。
func createScratchDatabase(t *testing.T, base, suffix, opts string) string {
	t.Helper()

	baseURL, err := url.Parse(base)
	if err != nil {
		t.Fatalf("parsing base database url: %v", err)
	}
	name := "rokuban_" + suffix + "_" + strconv.Itoa(os.Getpid())
	quoted := pgx.Identifier{name}.Sanitize()

	ctx := context.Background()
	conn, err := pgx.Connect(ctx, base)
	if err != nil {
		t.Fatalf("connecting to base database: %v", err)
	}
	if _, err := conn.Exec(ctx, "DROP DATABASE IF EXISTS "+quoted); err != nil {
		_ = conn.Close(ctx)
		t.Fatalf("dropping test database: %v", err)
	}
	if _, err := conn.Exec(ctx, "CREATE DATABASE "+quoted+" "+opts); err != nil {
		_ = conn.Close(ctx)
		t.Fatalf("creating scratch database: %v", err)
	}
	if err := conn.Close(ctx); err != nil {
		t.Fatalf("closing base database connection: %v", err)
	}

	dbURL := *baseURL
	dbURL.Path = "/" + name
	t.Cleanup(func() {
		cleanupConn, err := pgx.Connect(context.Background(), base)
		if err != nil {
			t.Errorf("connecting to drop scratch database: %v", err)
			return
		}
		defer func() { _ = cleanupConn.Close(context.Background()) }()
		if _, err := cleanupConn.Exec(context.Background(), "DROP DATABASE IF EXISTS "+quoted); err != nil {
			t.Errorf("dropping scratch database: %v", err)
		}
	})
	return dbURL.String()
}

func TestMigrateUpDown(t *testing.T) {
	t.Parallel()
	dbURL := testDatabaseURL(t)
	ctx := context.Background()

	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("migrate up: %v", err)
	}

	if err := MigrateDown(ctx, dbURL); err != nil {
		t.Fatalf("migrate down: %v", err)
	}
}

func TestNewPool(t *testing.T) {
	t.Parallel()
	dbURL := testDatabaseURL(t)
	ctx := context.Background()

	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("migrate up: %v", err)
	}
	t.Cleanup(func() {
		_ = MigrateDown(ctx, dbURL)
	})

	// 接続先はハードコードせず、実際に migrate した DB の URL から組む。
	// ハードコードしていたときは、ローカルでロール名が違うと必ず落ち、
	// パッケージ専用 DB を使うようになった後はマイグレーションしていない別 DB を
	// 指してしまって CI でも落ちた。
	cfg := dbConfigFromURL(t, dbURL)

	pool, err := NewPool(ctx, cfg, nil, 0, 0)
	if err != nil {
		t.Fatalf("NewPool: %v", err)
	}
	defer pool.Close()

	var latestVersion int64
	err = pool.QueryRow(ctx, "SELECT max(version_id) FROM goose_db_version").Scan(&latestVersion)
	if err != nil {
		t.Fatalf("query: %v", err)
	}
	if latestVersion <= 0 {
		t.Errorf("latest goose migration version = %d, want a positive version", latestVersion)
	}

	var schemaInfoExists bool
	err = pool.QueryRow(ctx, "SELECT to_regclass('public.schema_info') IS NOT NULL").Scan(&schemaInfoExists)
	if err != nil {
		t.Fatalf("checking schema_info: %v", err)
	}
	if schemaInfoExists {
		t.Error("schema_info still exists")
	}

	var deleteAction string
	err = pool.QueryRow(ctx, `
		SELECT confdeltype::text
		FROM pg_constraint
		WHERE conname = 'recording_processing_policy_recording_id_fkey'
	`).Scan(&deleteAction)
	if err != nil {
		t.Fatalf("checking recording_processing_policy FK: %v", err)
	}
	if deleteAction != "a" {
		t.Errorf("recording_processing_policy delete action = %q, want NO ACTION (a)", deleteAction)
	}

	var ruleIndexExists bool
	err = pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM pg_indexes
			WHERE schemaname = 'public' AND indexname = 'recordings_rule_id_idx'
		)
	`).Scan(&ruleIndexExists)
	if err != nil {
		t.Fatalf("checking recordings rule_id index: %v", err)
	}
	if !ruleIndexExists {
		t.Error("recordings_rule_id_idx does not exist")
	}
}

func TestNewPoolRejectsUnsupportedLocale(t *testing.T) {
	t.Parallel()
	baseURL := testDatabaseURL(t)
	dbURL := createScratchDatabase(t, baseURL, "ctype_c", "TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'")
	ctx := context.Background()

	wants := []string{
		"pg_trgm similarity(",
		`regex '録画' ~ '^\w+$'`,
		"case-insensitive regex",
		`datctype="C"`,
		"datlocprovider=",
	}
	assertLocaleError := func(name string, err error) {
		t.Helper()
		if err == nil {
			t.Fatalf("%s: want a locale error, got nil", name)
		}
		for _, w := range wants {
			if !strings.Contains(err.Error(), w) {
				t.Errorf("%s error = %v, want it to contain %q", name, err, w)
			}
		}
	}

	assertLocaleError("MigrateUp", MigrateUp(ctx, dbURL))

	pool, err := NewPool(ctx, dbConfigFromURL(t, dbURL), nil, 0, 0)
	if pool != nil {
		pool.Close() // 誤って成功しても cleanup の DROP を妨げない
	}
	assertLocaleError("NewPool", err)
}

func TestNewPoolRejectsUnmigratedDatabase(t *testing.T) {
	t.Parallel()
	baseURL := testDatabaseURL(t)
	dbURL := createScratchDatabase(t, baseURL, "empty", "TEMPLATE template0")

	pool, err := NewPool(context.Background(), dbConfigFromURL(t, dbURL), nil, 0, 0)
	if pool != nil {
		pool.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "migrate up") {
		t.Fatalf("NewPool error = %v, want a `migrate up` hint", err)
	}
	if strings.Contains(err.Error(), "LC_CTYPE") {
		t.Fatalf("NewPool error = %v, must not look like a locale problem", err)
	}
}

func TestNewPool_ConnectionFailure(t *testing.T) {
	t.Parallel()
	cfg := config.DBConfig{
		Host:     "localhost",
		Port:     59999,
		User:     "nonexistent",
		Password: "nonexistent",
		Database: "nonexistent",
		SSLMode:  "disable",
	}

	ctx := context.Background()
	_, err := NewPool(ctx, cfg, nil, 0, 0)
	if err == nil {
		t.Fatal("expected connection error, got nil")
	}
}

// TestNewPool_APIStatementTimeout_Enforced は db.api_statement_timeout が実際に
// クエリを打ち切ることを、pg_sleep で意図的に超過させて確認する
// （docs/workflow.md §テスト: 設定値を読んだだけのテストにしない）。
func TestNewPool_APIStatementTimeout_Enforced(t *testing.T) {
	t.Parallel()
	dbURL := testDatabaseURL(t)
	ctx := context.Background()

	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("migrate up: %v", err)
	}
	t.Cleanup(func() {
		_ = MigrateDown(ctx, dbURL)
	})

	cfg := dbConfigFromURL(t, dbURL)
	cfg.APIStatementTimeout = 200 * time.Millisecond

	t.Run("api role: statement_timeout aborts a slow query", func(t *testing.T) {
		pool, err := NewPool(ctx, cfg, []string{"api"}, 0, 0)
		if err != nil {
			t.Fatalf("NewPool: %v", err)
		}
		defer pool.Close()

		_, err = pool.Exec(ctx, "SELECT pg_sleep(2)")
		if err == nil {
			t.Fatal("expected pg_sleep(2) to be aborted by statement_timeout, got nil error")
		}
		if !strings.Contains(err.Error(), "statement timeout") {
			t.Errorf("error = %v, want it to mention statement timeout", err)
		}
	})

	t.Run("no api role: the same slow query is not aborted", func(t *testing.T) {
		pool, err := NewPool(ctx, cfg, []string{"worker"}, 0, 0)
		if err != nil {
			t.Fatalf("NewPool: %v", err)
		}
		defer pool.Close()

		// api_statement_timeout（200ms）が worker ロールには効かないことを、
		// それを大きく超える 1 秒の pg_sleep が成功することで確認する。
		if _, err := pool.Exec(ctx, "SELECT pg_sleep(1)"); err != nil {
			t.Errorf("pg_sleep(1) should succeed without the api role, got: %v", err)
		}
	})
}

// dbConfigFromURL は接続 URL を config.DBConfig に変換する。
// DBConfig → DSN → プールという経路そのものを検証したいので、URL を直接
// pgxpool に渡すのではなく DBConfig を経由させる。
func dbConfigFromURL(t *testing.T, raw string) config.DBConfig {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("parsing database url: %v", err)
	}
	port := 5432
	if p := u.Port(); p != "" {
		port, err = strconv.Atoi(p)
		if err != nil {
			t.Fatalf("parsing port %q: %v", p, err)
		}
	}
	password, _ := u.User.Password()
	sslMode := u.Query().Get("sslmode")
	if sslMode == "" {
		sslMode = "disable"
	}
	return config.DBConfig{
		Host:     u.Hostname(),
		Port:     port,
		User:     u.User.Username(),
		Password: password,
		Database: strings.TrimPrefix(u.Path, "/"),
		SSLMode:  sslMode,
	}
}
