package mysqldb_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/pressly/goose/v3"

	"github.com/fetburner/rokuban/internal/mysqldb"
	"github.com/fetburner/rokuban/internal/mysqltest"
)

// seedAlignRecording は録画を 1 件入れて ID を返す。テストごとに DB が別なので event_id は固定でよい。
func seedAlignRecording(t *testing.T, db *sql.DB) int64 {
	t.Helper()
	res, err := db.ExecContext(context.Background(), `
INSERT INTO recordings (source, site, network_id, service_id, event_id, service_name, channel_type, channel, title, program_start_at, program_duration_ms, status)
VALUES ('manual', 'test', 1, 1, 1, 'svc', 'GR', 'ch', 't', '2030-01-01 00:00:00.000000', 1000, 'finished')`)
	if err != nil {
		t.Fatalf("seeding recording: %v", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("reading recording ID: %v", err)
	}
	return id
}

// insertAlignRecording は event_id を変えた録画を 1 件入れる。同じ録画に original は 1 つしか持てない。
func insertAlignRecording(ctx context.Context, db *sql.DB, eventID int64) (int64, error) {
	res, err := db.ExecContext(ctx, `
INSERT INTO recordings (source, site, network_id, service_id, event_id, service_name, channel_type, channel, title, program_start_at, program_duration_ms, status)
VALUES ('manual', 'test', 1, 1, ?, 'svc', 'GR', 'ch', 't', '2030-01-01 00:00:00.000000', 1000, 'finished')`, eventID)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// seedAlignTransferCopy は pending の転送コピーを 1 件入れて copy_id を返す。
func seedAlignTransferCopy(t *testing.T, db *sql.DB) int64 {
	t.Helper()
	ctx := context.Background()
	recordingID := seedAlignRecording(t, db)
	res, err := db.ExecContext(ctx, `INSERT INTO media_assets (recording_id, kind, size_bytes) VALUES (?, 'original', 0)`, recordingID)
	if err != nil {
		t.Fatalf("seeding media asset: %v", err)
	}
	assetID, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("reading media asset ID: %v", err)
	}
	res, err = db.ExecContext(ctx, `INSERT INTO media_asset_copies (media_asset_id, store, rel_path, state, generation)
VALUES (?, 'test-store', 'orig/source.ts', 'pending', 0)`, assetID)
	if err != nil {
		t.Fatalf("seeding media asset copy: %v", err)
	}
	copyID, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("reading media asset copy ID: %v", err)
	}
	return copyID
}

// insertAlignTransferObject は同じ rel_path の行を入れる。2 回目の呼び出しが主キーの検査になる。
func insertAlignTransferObject(db *sql.DB, copyID int64) error {
	_, err := db.ExecContext(context.Background(), `INSERT INTO media_asset_transfer_objects (copy_id, rel_path) VALUES (?, 'transfer/object.mp4')`, copyID)
	return err
}

// TestTransferObjectsRejectDuplicateKey は同じ (copy_id, rel_path) の 2 回目の INSERT が一意キー違反になることを固定する。
// 00020 までの表には主キーが無く、この検査は落ちる。
func TestTransferObjectsRejectDuplicateKey(t *testing.T) {
	db := mysqltest.SetupMigratedDB(t)
	copyID := seedAlignTransferCopy(t, db)
	if err := insertAlignTransferObject(db, copyID); err != nil {
		t.Fatalf("first insert: %v", err)
	}
	err := insertAlignTransferObject(db, copyID)
	if !mysqldb.IsUniqueViolation(err) {
		t.Fatalf("second insert of the same (copy_id, rel_path) error = %v, want unique violation", err)
	}
}

// TestChapterSpansRejectSameStart は同じ (recording_id, start_ms) の 2 行が一意キー違反になることを固定する。
// 00020 までは索引が一意でないので、この検査は落ちる。
func TestChapterSpansRejectSameStart(t *testing.T) {
	db := mysqltest.SetupMigratedDB(t)
	recordingID := seedAlignRecording(t, db)
	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `INSERT INTO recording_chapter_ownership (recording_id) VALUES (?)`, recordingID); err != nil {
		t.Fatalf("seeding chapter ownership: %v", err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO recording_chapter_spans (recording_id, start_ms, end_ms, label, cut) VALUES (?, 0, 10000, 'a', TRUE)`, recordingID); err != nil {
		t.Fatalf("first span insert: %v", err)
	}
	_, err := db.ExecContext(ctx, `INSERT INTO recording_chapter_spans (recording_id, start_ms, end_ms, label, cut) VALUES (?, 0, 20000, 'b', TRUE)`, recordingID)
	if !mysqldb.IsUniqueViolation(err) {
		t.Fatalf("second span with the same start_ms error = %v, want unique violation", err)
	}
}

// TestCircuitBreakerTrippedAtAfter2038 は 2038-01-19 を過ぎた tripped_at が書けて同じ値で読めることを固定する。
// TIMESTAMP のままだと書き込みが範囲外で失敗する。
func TestCircuitBreakerTrippedAtAfter2038(t *testing.T) {
	db := mysqltest.SetupMigratedDB(t)
	ctx := context.Background()
	want := time.Date(2038, 1, 20, 3, 14, 7, 123456000, time.UTC)
	if _, err := db.ExecContext(ctx, `INSERT INTO circuit_breakers (scope, name, tripped_at, pending, threshold, detail)
VALUES ('test', 'breaker', ?, 1, 1, JSON_OBJECT())`, want); err != nil {
		t.Fatalf("inserting breaker tripped after 2038: %v", err)
	}
	var got time.Time
	if err := db.QueryRowContext(ctx, `SELECT tripped_at FROM circuit_breakers WHERE scope = 'test' AND name = 'breaker'`).Scan(&got); err != nil {
		t.Fatalf("reading tripped_at: %v", err)
	}
	if !got.Equal(want) {
		t.Fatalf("tripped_at = %s, want %s", got.UTC().Format(time.RFC3339Nano), want.Format(time.RFC3339Nano))
	}
}

// TestMigration00021RoundTrip は 00021 を版 20 まで戻して重複 INSERT が通り、Up で主キーが戻ることを固定する。
// 1 段だけ戻すと、後続の migration が増えたときに 00021 ではない版を戻すので、版を名指しする。
// 00020 までの表には主キーが無く、Up 後の重複検査は落ちる。
func TestMigration00021RoundTrip(t *testing.T) {
	db := mysqltest.SetupMigratedDB(t)
	ctx := context.Background()
	copyID := seedAlignTransferCopy(t, db)
	if err := insertAlignTransferObject(db, copyID); err != nil {
		t.Fatalf("first insert: %v", err)
	}
	// 埋め込みと同じ migrations を、テストのパッケージディレクトリ（go test の作業dir）から読んで版 20 まで戻す。
	provider, err := goose.NewProvider(goose.DialectMySQL, db, os.DirFS("migrations"))
	if err != nil {
		t.Fatalf("creating goose provider: %v", err)
	}
	if _, err := provider.DownTo(ctx, 20); err != nil {
		t.Fatalf("DownTo(20): %v", err)
	}
	if err := insertAlignTransferObject(db, copyID); err != nil {
		t.Fatalf("duplicate insert at version 20 should succeed (no primary key): %v", err)
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM media_asset_transfer_objects WHERE copy_id = ?`, copyID); err != nil {
		t.Fatalf("clearing duplicates before Up: %v", err)
	}
	if err := mysqldb.MigrateUp(ctx, db); err != nil {
		t.Fatalf("MigrateUp after DownTo(20): %v", err)
	}
	if err := mysqldb.CheckMigrationsCurrent(ctx, db); err != nil {
		t.Fatalf("CheckMigrationsCurrent: %v", err)
	}
	if err := insertAlignTransferObject(db, copyID); err != nil {
		t.Fatalf("first insert after Up: %v", err)
	}
	if err := insertAlignTransferObject(db, copyID); !mysqldb.IsUniqueViolation(err) {
		t.Fatalf("duplicate insert after Up error = %v, want unique violation", err)
	}
}

// TestInspectionRequiresAnInspectorVersion は、版を書かない検査の完了が拒まれることを固定する。
// PostgreSQL の同名のテストと同じ主張である。
func TestInspectionRequiresAnInspectorVersion(t *testing.T) {
	db := mysqltest.SetupMigratedDB(t)
	ctx := context.Background()
	res, err := db.ExecContext(ctx, `INSERT INTO media_assets (recording_id, kind, size_bytes) VALUES (?, 'original', 1)`,
		seedAlignRecording(t, db))
	if err != nil {
		t.Fatalf("seeding media asset: %v", err)
	}
	assetID, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("reading media asset ID: %v", err)
	}

	_, err = db.ExecContext(ctx, `
INSERT INTO media_asset_inspections (media_asset_id, inspector, scanned_size_bytes)
VALUES (?, 'ts', 1)`, assetID)

	// 1364 は ER_NO_DEFAULT_FOR_FIELD。
	var mysqlErr *mysql.MySQLError
	if !errors.As(err, &mysqlErr) || mysqlErr.Number != 1364 || !strings.Contains(mysqlErr.Message, "inspector_version") {
		t.Fatalf("inserting without inspector_version: err = %v, want error 1364 for inspector_version", err)
	}
}

// TestMigration00024KeepsTSCompletions は、00023 の TS 計測記録が 00024 で
// inspector = 'ts' の検査の完了として残り、現在のサイズに一致する行だけが
// drop summary の current_ts_scanned_originals に現れることを固定する。版 2 より前の完了は
// 削除可否の述語 current_inspected_originals には入らない（読み直しを待つ）。
// 版を名指しするのは、後続の migration が増えても 00024 を検査し続けるためである。
func TestMigration00024KeepsTSCompletions(t *testing.T) {
	db := mysqltest.SetupMigratedDB(t)
	ctx := context.Background()
	provider, err := goose.NewProvider(goose.DialectMySQL, db, os.DirFS("migrations"))
	if err != nil {
		t.Fatalf("creating goose provider: %v", err)
	}
	if _, err := provider.DownTo(ctx, 23); err != nil {
		t.Fatalf("DownTo(23): %v", err)
	}
	insertAsset := func(size int64) int64 {
		recordingID, err := insertAlignRecording(ctx, db, size)
		if err != nil {
			t.Fatalf("seeding recording: %v", err)
		}
		res, err := db.ExecContext(ctx, `INSERT INTO media_assets (recording_id, kind, size_bytes) VALUES (?, 'original', ?)`, recordingID, size)
		if err != nil {
			t.Fatalf("seeding media asset: %v", err)
		}
		id, err := res.LastInsertId()
		if err != nil {
			t.Fatalf("reading media asset ID: %v", err)
		}
		return id
	}
	currentID, staleSizeID := insertAsset(100), insertAsset(200)
	for id, scanned := range map[int64]int64{currentID: 100, staleSizeID: 199} {
		if _, err := db.ExecContext(ctx, `INSERT INTO media_asset_ts_scans (media_asset_id, scanned_size_bytes) VALUES (?, ?)`, id, scanned); err != nil {
			t.Fatalf("seeding 00023 TS scan record: %v", err)
		}
	}
	if err := mysqldb.MigrateUp(ctx, db); err != nil {
		t.Fatalf("MigrateUp after DownTo(23): %v", err)
	}
	for _, id := range []int64{currentID, staleSizeID} {
		var inspector string
		if err := db.QueryRowContext(ctx, `SELECT inspector FROM media_asset_inspections WHERE media_asset_id = ?`, id).Scan(&inspector); err != nil || inspector != "ts" {
			t.Fatalf("inspector for asset %d = %q, err %v, want ts", id, inspector, err)
		}
	}
	for view, wantIDs := range map[string][]int64{"current_inspected_originals": nil, "current_ts_scanned_originals": {currentID}} {
		rows, err := db.QueryContext(ctx, `SELECT media_asset_id FROM `+view+` ORDER BY media_asset_id`)
		if err != nil {
			t.Fatalf("querying %s: %v", view, err)
		}
		var got []int64
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				t.Fatal(err)
			}
			got = append(got, id)
		}
		_ = rows.Close()
		if !slices.Equal(got, wantIDs) {
			t.Errorf("%s = %v, want %v", view, got, wantIDs)
		}
	}
	var n int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'media_asset_ts_scans'`).Scan(&n); err != nil || n != 0 {
		t.Errorf("media_asset_ts_scans exists after 00024 (count %d, err %v), want gone", n, err)
	}
}

// TestMigration00025RewritesLabelRuleTriggers は、00025 の戻しと当て直しでラベル規則の
// トリガーが入れ替わり、どちらの形でも録画の INSERT が当たりを書くことを固定する。
// 版を名指しするのは、後続の migration が増えても 00025 を検査し続けるためである。
func TestMigration00025RewritesLabelRuleTriggers(t *testing.T) {
	db := mysqltest.SetupMigratedDB(t)
	ctx := context.Background()
	provider, err := goose.NewProvider(goose.DialectMySQL, db, os.DirFS("migrations"))
	if err != nil {
		t.Fatalf("creating goose provider: %v", err)
	}
	if _, err := db.ExecContext(ctx, "INSERT INTO label_rules (`key`, value, keyword, priority, value_key) VALUES ('series', 't', 't', 0, 't')"); err != nil {
		t.Fatalf("seeding label rule: %v", err)
	}
	readsView := func() bool {
		t.Helper()
		var statement string
		if err := db.QueryRowContext(ctx, `SELECT ACTION_STATEMENT FROM information_schema.triggers
WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME = 'recordings_label_rule_sync_insert'`).Scan(&statement); err != nil {
			t.Fatalf("reading the label rule insert trigger: %v", err)
		}
		return strings.Contains(statement, "label_rule_winners")
	}
	eventID := int64(2500)
	assertHit := func(stage string) {
		t.Helper()
		eventID++
		recordingID, err := insertAlignRecording(ctx, db, eventID)
		if err != nil {
			t.Fatalf("%s: inserting recording: %v", stage, err)
		}
		var n int
		if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM label_rule_hits WHERE recording_id = ?`, recordingID).Scan(&n); err != nil || n != 1 {
			t.Fatalf("%s: label rule hits for the new recording = %d (err %v), want 1", stage, n, err)
		}
	}
	if readsView() {
		t.Fatal("after 00025 the insert trigger still reads label_rule_winners")
	}
	assertHit("after 00025")
	if _, err := provider.DownTo(ctx, 24); err != nil {
		t.Fatalf("DownTo(24): %v", err)
	}
	if !readsView() {
		t.Fatal("after DownTo(24) the insert trigger does not read label_rule_winners")
	}
	assertHit("after DownTo(24)")
	if err := mysqldb.MigrateUp(ctx, db); err != nil {
		t.Fatalf("MigrateUp after DownTo(24): %v", err)
	}
	if readsView() {
		t.Fatal("after MigrateUp the insert trigger reads label_rule_winners")
	}
}

// TestMigration00026StoresLabelRuleKeywordKey は、00026 が label_rules.keyword_key を STORED にし、
// 戻しで VIRTUAL に戻すこと、どちらの形でも同じ値と同じ列の位置になることを固定する。
// 版を名指しするのは、後続の migration が増えても 00026 を検査し続けるためである。
func TestMigration00026StoresLabelRuleKeywordKey(t *testing.T) {
	db := mysqltest.SetupMigratedDB(t)
	ctx := context.Background()
	provider, err := goose.NewProvider(goose.DialectMySQL, db, os.DirFS("migrations"))
	if err != nil {
		t.Fatalf("creating goose provider: %v", err)
	}
	// 全角英数・全角空白の写像と、LIKE の特殊文字（! % _）の退避を両方通す。
	if _, err := db.ExecContext(ctx, "INSERT INTO label_rules (`key`, value, keyword, priority, value_key) VALUES ('series', 'v', 'Ａｂ１%_!　X', 0, 'v')"); err != nil {
		t.Fatalf("seeding label rule: %v", err)
	}
	const want = "ab1!%!_!! x"
	// 生成式は Up でも Down でも変わらない。最初に読んだ式を基準にして、以後の段階と比べる。
	var expression string
	assertColumn := func(stage, extra string) {
		t.Helper()
		var gotExtra, gotExpression string
		var position int
		if err := db.QueryRowContext(ctx, `SELECT EXTRA, ORDINAL_POSITION, GENERATION_EXPRESSION FROM information_schema.columns
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'label_rules' AND COLUMN_NAME = 'keyword_key'`).Scan(&gotExtra, &position, &gotExpression); err != nil {
			t.Fatalf("%s: reading keyword_key column: %v", stage, err)
		}
		var valuePosition int
		if err := db.QueryRowContext(ctx, `SELECT ORDINAL_POSITION FROM information_schema.columns
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'label_rules' AND COLUMN_NAME = 'value_key'`).Scan(&valuePosition); err != nil {
			t.Fatalf("%s: reading value_key column: %v", stage, err)
		}
		if gotExtra != extra || position != valuePosition+1 {
			t.Fatalf("%s: keyword_key is %q at %d (value_key at %d), want %q right after value_key", stage, gotExtra, position, valuePosition, extra)
		}
		if gotExpression == "" {
			t.Fatalf("%s: keyword_key has no generation expression", stage)
		}
		if expression == "" {
			expression = gotExpression
		} else if gotExpression != expression {
			t.Fatalf("%s: keyword_key generation expression changed", stage)
		}
		var got string
		if err := db.QueryRowContext(ctx, `SELECT keyword_key FROM label_rules`).Scan(&got); err != nil || got != want {
			t.Fatalf("%s: keyword_key = %q (err %v), want %q", stage, got, err, want)
		}
	}
	assertColumn("after 00026", "STORED GENERATED")
	if _, err := provider.DownTo(ctx, 25); err != nil {
		t.Fatalf("DownTo(25): %v", err)
	}
	assertColumn("after DownTo(25)", "VIRTUAL GENERATED")
	if err := mysqldb.MigrateUp(ctx, db); err != nil {
		t.Fatalf("MigrateUp after DownTo(25): %v", err)
	}
	assertColumn("after MigrateUp", "STORED GENERATED")
}
