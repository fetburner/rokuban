package pgstore

import (
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/recordingsql"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestRecordingSearchPlanProbe は任意実行の診断。通常の CI は
// TestRecordingSearchDoesNotPrepare だけで実行経路を保護する。
// ROKUBAN_RECORDING_SEARCH_PLAN_PROBE=1 go test -count=1 -v -run '^TestRecordingSearchPlanProbe$' ./internal/store/pgstore
func TestRecordingSearchPlanProbe(t *testing.T) {
	t.Parallel()
	if os.Getenv("ROKUBAN_RECORDING_SEARCH_PLAN_PROBE") != "1" {
		t.Skip("set ROKUBAN_RECORDING_SEARCH_PLAN_PROBE=1 to run")
	}
	ctx := t.Context()
	writer := testutil.SetupDB(t)
	wantID := dbtest.Recording(t, writer, func(p *dbtest.RecordingParams) {
		p.Title = "fixture " + recordingSearchNeedle
		p.ProgramStartAt = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	})
	if _, err := writer.Exec(ctx, `
INSERT INTO recordings (
    source, site, network_id, service_id, event_id, service_name, channel_type,
    channel, title, is_free, program_start_at, program_duration_ms, status
)
SELECT 'manual', 'default', 32678, 5168, n % 65536, 'Fixture channel', 'GR',
       '27', 'other recording ' || n, true, timestamptz '2026-01-01T00:00:00Z' + n * interval '1 second',
       1800000, 'finished'
FROM generate_series(1, 80000) AS n`); err != nil {
		t.Fatalf("seeding recording search probe: %v", err)
	}
	if _, err := writer.Exec(ctx, "VACUUM (ANALYZE) recordings"); err != nil {
		t.Fatalf("analyzing recording search probe: %v", err)
	}

	reader := recordingSearchReader(t)
	pid, _ := recordingSearchPreparedStatements(t, reader)
	if _, err := reader.Exec(ctx, "SET plan_cache_mode = auto", pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatal(err)
	}
	recordings := NewRecordings(reader, dbtest.StoreName)
	filter := store.RecordingFilter{Q: recordingSearchNeedle, QTarget: "title", SortDesc: true, Limit: 50}
	for call := 1; call <= 12; call++ {
		start := time.Now()
		rows, err := recordings.List(ctx, filter, store.AllRecordingGroups)
		elapsed := time.Since(start)
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) != 1 || rows[0].ID != wantID {
			t.Fatalf("List call %d: got %d rows, want only recording %d", call, len(rows), wantID)
		}
		afterPID, statements := recordingSearchPreparedStatements(t, reader)
		if afterPID != pid || statements != "" {
			t.Fatalf("List call %d: backend %d (want %d), named statements: %q", call, afterPID, pid, statements)
		}
		t.Logf("List: call=%d elapsed=%v backend=%d named=0", call, elapsed, pid)
	}

	// 比較対象は同じ SQL と同じ引数・射影を、pgx の名前付き文で実行する。
	// 本番 List とは別の診断経路で、以後の測定は 1 接続を保持する。
	dialect := &recordingDialect{storeName: dbtest.StoreName}
	sql, projection, err := recordingsql.List(dialect, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := reader.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	if actual := conn.Conn().PgConn().PID(); actual != uint32(pid) {
		t.Fatalf("comparison backend changed from %d to %d", pid, actual)
	}
	var version string
	if err := conn.QueryRow(ctx, "SHOW server_version", pgx.QueryExecModeSimpleProtocol).Scan(&version); err != nil {
		t.Fatal(err)
	}
	t.Logf("PostgreSQL %s; fixture recordings=80001, title matches=1", version)

	var name string
	for call := 1; call <= 12; call++ {
		start := time.Now()
		rows, err := conn.Query(ctx, sql, dialect.args...)
		if err != nil {
			t.Fatal(err)
		}
		var ids []int64
		for rows.Next() {
			row, err := projection.Scan(rows)
			if err != nil {
				rows.Close()
				t.Fatal(err)
			}
			ids = append(ids, row.ID)
		}
		elapsed := time.Since(start)
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if len(ids) != 1 || ids[0] != wantID {
			t.Fatalf("cached call %d: got recording IDs %v, want [%d]", call, ids, wantID)
		}
		var custom, generic int64
		if err := conn.QueryRow(ctx, `
SELECT name, custom_plans, generic_plans
FROM pg_prepared_statements
WHERE statement = $1`, pgx.QueryExecModeSimpleProtocol, sql).Scan(&name, &custom, &generic); err != nil {
			t.Fatalf("inspecting cached statement after call %d: %v", call, err)
		}
		t.Logf("cached/auto: call=%d elapsed=%v backend=%d name=%s custom=%d generic=%d",
			call, elapsed, pid, name, custom, generic)
	}

	// auto で選ばれるプランとは区別し、比較用として両プランを明示的に取る。
	placeholders := make([]string, len(dialect.args))
	for i := range placeholders {
		placeholders[i] = fmt.Sprintf("$%d", i+1)
	}
	explain := "EXPLAIN (ANALYZE, BUFFERS) EXECUTE " + pgx.Identifier{name}.Sanitize() +
		"(" + strings.Join(placeholders, ", ") + ")"
	args := append([]any{pgx.QueryExecModeSimpleProtocol}, dialect.args...)
	for _, mode := range []string{"force_custom_plan", "force_generic_plan"} {
		if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+mode, pgx.QueryExecModeSimpleProtocol); err != nil {
			t.Fatal(err)
		}
		rows, err := conn.Query(ctx, explain, args...)
		if err != nil {
			t.Fatal(err)
		}
		lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s (separate from auto timings):\n%s", mode, strings.Join(lines, "\n"))
	}
}
