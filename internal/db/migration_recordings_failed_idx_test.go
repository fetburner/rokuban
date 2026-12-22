package db

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// TestRecordingsFailedIndexMigration は、失敗の一覧の部分索引（移行 00086）が、日時・ID の降順の列と
// 通常一覧の status=failed の述語で作られ、巻き戻すと消えることを確かめる。
func TestRecordingsFailedIndexMigration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbURL := testDatabaseURL(t)
	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("migrating to latest before setup: %v", err)
	}
	migrateDownTo(t, dbURL, 85)
	t.Cleanup(func() {
		if err := MigrateUp(context.Background(), dbURL); err != nil {
			t.Errorf("restoring latest schema: %v", err)
		}
	})
	if exists := recordingsFailedIndexExists(t, dbURL); exists {
		t.Fatal("recordings_failed_program_start_at_id_idx exists before the migration")
	}
	migrateUpTo(t, dbURL, 86)

	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("opening migrated test database: %v", err)
	}
	var unique bool
	var definition, predicate string
	if err := pool.QueryRow(ctx, `
		SELECT i.indisunique, pg_get_indexdef(i.indexrelid), pg_get_expr(i.indpred, i.indrelid)
		FROM pg_index i
		WHERE i.indexrelid = 'public.recordings_failed_program_start_at_id_idx'::regclass`,
	).Scan(&unique, &definition, &predicate); err != nil {
		pool.Close()
		t.Fatalf("reading recordings_failed_program_start_at_id_idx definition: %v", err)
	}
	pool.Close()
	if unique {
		t.Error("recordings_failed_program_start_at_id_idx is unique, want non-unique")
	}
	// 列ごとの pg_get_indexdef は DESC を出さないので、索引全体の定義から列と順序を読む。
	if !strings.Contains(definition, "USING btree (program_start_at DESC, id DESC) WHERE") {
		t.Errorf("recordings_failed_program_start_at_id_idx = %q, want a btree on (program_start_at DESC, id DESC)", definition)
	}
	normalized := strings.Join(strings.Fields(strings.NewReplacer("(", "", ")", "", "::text", "").Replace(predicate)), " ")
	if want := "status = 'failed' AND deleted_at IS NULL AND superseded_at IS NULL"; normalized != want {
		t.Errorf("recordings_failed_program_start_at_id_idx predicate = %q, want %s", predicate, want)
	}

	migrateDownTo(t, dbURL, 85)
	if exists := recordingsFailedIndexExists(t, dbURL); exists {
		t.Error("recordings_failed_program_start_at_id_idx still exists after rolling back")
	}
}

func recordingsFailedIndexExists(t *testing.T, dbURL string) bool {
	t.Helper()
	pool, err := pgxpool.New(context.Background(), dbURL)
	if err != nil {
		t.Fatalf("opening test database: %v", err)
	}
	defer pool.Close()
	var exists bool
	if err := pool.QueryRow(context.Background(), `
		SELECT EXISTS (
			SELECT 1 FROM pg_indexes
			WHERE schemaname = 'public' AND indexname = 'recordings_failed_program_start_at_id_idx')`,
	).Scan(&exists); err != nil {
		t.Fatalf("checking recordings_failed_program_start_at_id_idx: %v", err)
	}
	return exists
}
