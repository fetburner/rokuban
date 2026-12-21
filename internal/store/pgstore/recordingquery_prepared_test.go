package pgstore

import (
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/testutil"
)

const recordingSearchNeedle = "zxqvcanary"

// TestRecordingSearchDoesNotPrepare は実際の一覧経路が名前付き文を残さない
// ことを検査する。プラン選択や時間は PostgreSQL の版、統計、負荷に依存する。
func TestRecordingSearchDoesNotPrepare(t *testing.T) {
	t.Parallel()
	writer := testutil.SetupDB(t)
	wantID := dbtest.Recording(t, writer, func(p *dbtest.RecordingParams) {
		p.Title = "fixture " + recordingSearchNeedle
	})
	dbtest.Recording(t, writer, func(p *dbtest.RecordingParams) {
		p.Title = "unrelated recording"
	})

	reader := recordingSearchReader(t)
	pid, before := recordingSearchPreparedStatements(t, reader)
	if before != "" {
		t.Fatalf("reader backend %d unexpectedly started with named statements: %s", pid, before)
	}

	recordings := NewRecordings(reader, dbtest.StoreName)
	filter := store.RecordingFilter{Q: recordingSearchNeedle, QTarget: "title", SortDesc: true, Limit: 50}
	for call := 1; call <= 12; call++ {
		rows, err := recordings.List(t.Context(), filter, store.AllRecordingGroups)
		if err != nil {
			t.Fatalf("List call %d: %v", call, err)
		}
		if len(rows) != 1 {
			t.Fatalf("List call %d returned %d rows, want 1", call, len(rows))
		}
		if rows[0].ID != wantID {
			t.Fatalf("List call %d returned recording %d, want %d", call, rows[0].ID, wantID)
		}
		afterPID, after := recordingSearchPreparedStatements(t, reader)
		if afterPID != pid {
			t.Fatalf("List call %d: backend changed from %d to %d", call, pid, afterPID)
		}
		if after != "" {
			t.Fatalf("List call %d left named prepared statements: %s", call, after)
		}
	}
}

func recordingSearchReader(t *testing.T) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testutil.DatabaseURL(t))
	if err != nil {
		t.Fatalf("parsing reader pool config: %v", err)
	}
	cfg.MaxConns = 1
	// URL の pgx オプションによらず、List のモード指定を外すと名前付き文が残る設定にする。
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheStatement
	cfg.ConnConfig.StatementCacheCapacity = 16
	pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatalf("creating reader pool: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func recordingSearchPreparedStatements(t *testing.T, pool *pgxpool.Pool) (int32, string) {
	t.Helper()
	var pid int32
	var statements string
	// 書き込みとは別の接続を使い、観測文自身も名前付き文にしない。
	err := pool.QueryRow(t.Context(), `
SELECT pg_backend_pid(),
       COALESCE(string_agg(name || ': ' || left(ltrim(statement, E'\\n '), 160), ', ' ORDER BY name), '')
FROM pg_prepared_statements`, pgx.QueryExecModeSimpleProtocol).Scan(&pid, &statements)
	if err != nil {
		t.Fatalf("inspecting named prepared statements: %v", err)
	}
	return pid, statements
}
