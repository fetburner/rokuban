package mysqltest

import (
	"context"
	"database/sql"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// fingerprintQueries は、DB の形と中身を比べるための information_schema の問い合わせである。
// 値に DB 名が入る列（view の定義など）は、比べる前に DB 名を置き換える。
var fingerprintQueries = []struct{ kind, query string }{
	{"schema", "SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME, DEFAULT_ENCRYPTION FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()"},
	{"table", "SELECT TABLE_NAME, TABLE_TYPE, ENGINE, ROW_FORMAT, TABLE_COLLATION, CREATE_OPTIONS, TABLE_COMMENT, AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()"},
	{"column", "SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, COLUMN_DEFAULT, IS_NULLABLE, COLUMN_TYPE, CHARACTER_SET_NAME, COLLATION_NAME, COLUMN_KEY, EXTRA, GENERATION_EXPRESSION, SRS_ID, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()"},
	{"index", "SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, COLLATION, SUB_PART, PACKED, NULLABLE, INDEX_TYPE, COMMENT, INDEX_COMMENT, IS_VISIBLE, EXPRESSION FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()"},
	{"constraint", "SELECT TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE, ENFORCED FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE()"},
	{"check", "SELECT CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()"},
	{"key", "SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, ORDINAL_POSITION, POSITION_IN_UNIQUE_CONSTRAINT, REFERENCED_TABLE_SCHEMA = DATABASE(), REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE()"},
	{"fk", "SELECT TABLE_NAME, CONSTRAINT_NAME, UNIQUE_CONSTRAINT_SCHEMA = DATABASE(), UNIQUE_CONSTRAINT_NAME, MATCH_OPTION, UPDATE_RULE, DELETE_RULE, REFERENCED_TABLE_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()"},
	{"trigger", "SELECT TRIGGER_NAME, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, ACTION_ORDER, ACTION_CONDITION, ACTION_STATEMENT, ACTION_ORIENTATION, ACTION_TIMING, ACTION_REFERENCE_OLD_ROW, ACTION_REFERENCE_NEW_ROW, SQL_MODE, DEFINER, CHARACTER_SET_CLIENT, COLLATION_CONNECTION, DATABASE_COLLATION FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()"},
	{"view", "SELECT TABLE_NAME, VIEW_DEFINITION, CHECK_OPTION, IS_UPDATABLE, DEFINER, SECURITY_TYPE, CHARACTER_SET_CLIENT, COLLATION_CONNECTION FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()"},
	{"routine", "SELECT ROUTINE_NAME, ROUTINE_TYPE, DTD_IDENTIFIER, ROUTINE_DEFINITION, IS_DETERMINISTIC, SQL_DATA_ACCESS, SECURITY_TYPE, SQL_MODE, DEFINER FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()"},
	{"event", "SELECT EVENT_NAME, EVENT_DEFINITION, EVENT_TYPE, INTERVAL_VALUE, INTERVAL_FIELD, STATUS, SQL_MODE, DEFINER FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()"},
	{"partition", "SELECT TABLE_NAME, PARTITION_NAME, SUBPARTITION_NAME, PARTITION_METHOD, PARTITION_EXPRESSION, PARTITION_DESCRIPTION FROM information_schema.PARTITIONS WHERE TABLE_SCHEMA = DATABASE()"},
}

// fingerprint は db（名前は name）の形・中身と、db から取った接続のセッション設定を行の集合で返す。
func fingerprint(t *testing.T, db *sql.DB, name string) []string {
	t.Helper()
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("checking out connection: %v", err)
	}
	defer func() { _ = conn.Close() }()
	// 接続の設定は、統計の読み取り用に変える前に読む。
	var lines []string
	lines = append(lines, queryLines(t, conn, name, "session", "SELECT @@SESSION.foreign_key_checks, @@SESSION.unique_checks, @@SESSION.sql_mode, @@SESSION.transaction_isolation, @@SESSION.collation_connection, @@SESSION.character_set_client, @@SESSION.time_zone, @@SESSION.autocommit")...)
	if _, err := conn.ExecContext(ctx, "SET SESSION information_schema_stats_expiry = 0"); err != nil {
		t.Fatalf("disabling information_schema statistics cache: %v", err)
	}
	// 行と CREATE TABLE を先に読んで全表を開いてから、information_schema を読む。TABLES.AUTO_INCREMENT は
	// 一度も開いていない表では NULL になり、開いた表では次の採番値になるので、開いたかどうかの差が値に出る。
	var tables []string
	tableRows, err := conn.QueryContext(ctx, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'")
	if err != nil {
		t.Fatalf("listing tables: %v", err)
	}
	for tableRows.Next() {
		var table string
		if err := tableRows.Scan(&table); err != nil {
			t.Fatalf("scanning table name: %v", err)
		}
		tables = append(tables, table)
	}
	if err := tableRows.Err(); err != nil {
		t.Fatalf("listing tables: %v", err)
	}
	_ = tableRows.Close()
	for _, table := range tables {
		var ignored, ddl string
		if err := conn.QueryRowContext(ctx, "SHOW CREATE TABLE `"+table+"`").Scan(&ignored, &ddl); err != nil {
			t.Fatalf("reading CREATE TABLE %s: %v", table, err)
		}
		lines = append(lines, "ddl "+table+" "+ddl)
		lines = append(lines, queryLines(t, conn, name, "row "+table, "SELECT * FROM `"+table+"`")...)
	}
	for _, q := range fingerprintQueries {
		lines = append(lines, queryLines(t, conn, name, q.kind, q.query)...)
	}
	slices.Sort(lines)
	return lines
}

func queryLines(t *testing.T, conn *sql.Conn, name, kind, query string) []string {
	t.Helper()
	rows, err := conn.QueryContext(context.Background(), query)
	if err != nil {
		t.Fatalf("querying %s: %v", kind, err)
	}
	defer func() { _ = rows.Close() }()
	columns, err := rows.Columns()
	if err != nil {
		t.Fatalf("reading columns of %s: %v", kind, err)
	}
	var lines []string
	for rows.Next() {
		values := make([]sql.NullString, len(columns))
		ptrs := make([]any, len(values))
		for i := range values {
			ptrs[i] = &values[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatalf("scanning %s: %v", kind, err)
		}
		fields := make([]string, len(values))
		for i, v := range values {
			if v.Valid {
				fields[i] = fmt.Sprintf("%s=%q", columns[i], strings.ReplaceAll(v.String, name, "<db>"))
			} else {
				fields[i] = columns[i] + "=NULL"
			}
		}
		lines = append(lines, kind+" "+strings.Join(fields, " "))
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterating %s: %v", kind, err)
	}
	return lines
}

// TestSnapshotInsertsRowsBeforeTriggers は、初期行を入れたときに trigger が動かないことを固定する。
// 初期行を持つ今の表には trigger が無く、TestSnapshotMatchesMigrations では順序の誤りが見えないので、合成したスナップショットで検査する。
func TestSnapshotInsertsRowsBeforeTriggers(t *testing.T) {
	ctx := context.Background()
	dsn := TestDSN(t)
	snap := &schemaSnapshot{
		tables: []string{
			"CREATE TABLE seeded (id BIGINT NOT NULL PRIMARY KEY) ENGINE=InnoDB",
			"CREATE TABLE seeded_log (id BIGINT NOT NULL PRIMARY KEY) ENGINE=InnoDB",
		},
		rows:     []tableRows{{table: "seeded", columns: []string{"id"}, values: [][]any{{int64(1)}}}},
		triggers: []string{"CREATE TRIGGER seeded_ai AFTER INSERT ON seeded FOR EACH ROW INSERT INTO seeded_log (id) VALUES (NEW.id)"},
	}
	db, name, err := newDatabaseFromSnapshot(ctx, dsn, snap)
	if err != nil {
		t.Fatalf("building database from synthetic snapshot: %v", err)
	}
	t.Cleanup(func() { _ = db.Close(); dropDatabase(t, dsn, name) })
	var seeded, logged int
	if err := db.QueryRowContext(ctx, "SELECT (SELECT COUNT(*) FROM seeded), (SELECT COUNT(*) FROM seeded_log)").Scan(&seeded, &logged); err != nil {
		t.Fatalf("counting rows: %v", err)
	}
	if seeded != 1 || logged != 0 {
		t.Fatalf("seeded=%d seeded_log=%d, want 1 and 0 (the trigger must not fire for initial rows)", seeded, logged)
	}
	// trigger 自体は作られている（後から入れた行では動く）。
	if _, err := db.ExecContext(ctx, "INSERT INTO seeded (id) VALUES (2)"); err != nil {
		t.Fatalf("inserting after build: %v", err)
	}
	if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM seeded_log").Scan(&logged); err != nil {
		t.Fatalf("counting log rows: %v", err)
	}
	if logged != 1 {
		t.Fatalf("seeded_log=%d after an insert, want 1", logged)
	}
}

// TestSnapshotMatchesMigrations は、スナップショットから組み立てた DB が、実 migration を全適用した DB と
// 形・初期行（migration の版を含む）・接続設定で一致することを固定する。
// スナップショットは比べる相手の DB から読む。別々に migration した 2 つの DB は、適用時刻を入れた列
// （goose の tstamp など）が必ず違うので、同じ DB から読んで完全一致で比べる。
func TestSnapshotMatchesMigrations(t *testing.T) {
	ctx := context.Background()
	dsn := TestDSN(t)
	migrated, migratedName, err := newDatabase(ctx, dsn)
	if err != nil {
		t.Fatalf("creating migrated database: %v", err)
	}
	t.Cleanup(func() { _ = migrated.Close(); dropDatabase(t, dsn, migratedName) })
	snap, err := readSnapshot(ctx, migrated)
	if err != nil {
		t.Fatalf("reading snapshot of the migrated database: %v", err)
	}
	built, builtName, err := newDatabaseFromSnapshot(ctx, dsn, snap)
	if err != nil {
		t.Fatalf("creating database from snapshot: %v", err)
	}
	t.Cleanup(func() { _ = built.Close(); dropDatabase(t, dsn, builtName) })

	want := fingerprint(t, migrated, migratedName)
	got := fingerprint(t, built, builtName)
	if len(want) < 100 {
		t.Fatalf("fingerprint of the migrated database has only %d lines; the comparison would be vacuous", len(want))
	}
	var missing, extra []string
	for _, line := range want {
		if !slices.Contains(got, line) {
			missing = append(missing, line)
		}
	}
	for _, line := range got {
		if !slices.Contains(want, line) {
			extra = append(extra, line)
		}
	}
	if len(missing) > 0 || len(extra) > 0 {
		t.Fatalf("snapshot database differs from migrated database\nonly in migrated (%d):\n  %s\nonly in snapshot (%d):\n  %s",
			len(missing), strings.Join(missing, "\n  "), len(extra), strings.Join(extra, "\n  "))
	}
	t.Logf("compared %d fingerprint lines", len(want))
}
