package mysqltest

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/fetburner/rokuban/internal/mysqldb"
)

// schemaSnapshot は、実 migration を全適用した DB から読み取った最終スキーマと初期行である。
// テスト用 DB をこの内容から直接組み立てると、migration を 1 本ずつ流すより文の数が減る。
// 読み取りはプロセスごとに 1 回で、元の DB は読み取り後に捨てる。
type schemaSnapshot struct {
	tables   []string // CREATE TABLE 文。FOREIGN_KEY_CHECKS=0 の接続で、表名順に流す
	rows     []tableRows
	views    []string // CREATE VIEW 文。参照先の view を先に置く
	triggers []string // CREATE TRIGGER 文。表・時機・操作ごとの ACTION_ORDER 順
}

type tableRows struct {
	table   string
	columns []string
	values  [][]any
}

var (
	snapshotOnce sync.Once
	snapshotVal  *schemaSnapshot
	errSnapshot  error
)

// loadSnapshot は、プロセスで最初の呼び出しのときだけ、実 migration を全適用した DB を作って読み取る。
func loadSnapshot(ctx context.Context, dsn string) (*schemaSnapshot, error) {
	snapshotOnce.Do(func() {
		db, name, err := newDatabase(ctx, dsn)
		if err != nil {
			errSnapshot = fmt.Errorf("creating migrated MySQL template database: %w", err)
			return
		}
		snap, readErr := readSnapshot(ctx, db)
		closeErr := db.Close()
		dropErr := dropDatabaseContext(ctx, dsn, name)
		if err := errors.Join(readErr, closeErr, dropErr); err != nil {
			errSnapshot = fmt.Errorf("reading MySQL schema snapshot: %w", err)
			return
		}
		snapshotVal = snap
	})
	return snapshotVal, errSnapshot
}

// newSnapshotDatabase は空の DB を作り、スナップショットから最終スキーマと初期行を組み立てる。
func newSnapshotDatabase(ctx context.Context, dsn string) (*sql.DB, string, error) {
	snap, err := loadSnapshot(ctx, dsn)
	if err != nil {
		return nil, "", err
	}
	return newDatabaseFromSnapshot(ctx, dsn, snap)
}

// newDatabaseFromSnapshot は空の DB を作り、snap を流して、テストに渡すプールを開く。
func newDatabaseFromSnapshot(ctx context.Context, dsn string, snap *schemaSnapshot) (*sql.DB, string, error) {
	name, databaseDSN, err := createEmptyDatabase(ctx, dsn)
	if err != nil {
		return nil, "", err
	}
	if err := snap.apply(ctx, databaseDSN); err != nil {
		return nil, "", joinCleanupError(ctx, dsn, name, fmt.Errorf("building MySQL test database from snapshot: %w", err))
	}
	db, err := mysqldb.OpenPool(ctx, databaseDSN)
	if err != nil {
		return nil, "", joinCleanupError(ctx, dsn, name, fmt.Errorf("opening MySQL test database: %w", err))
	}
	return db, name, nil
}

var (
	tableCollation   = regexp.MustCompile(`(?m)^\).* COLLATE=(\w+)`)
	columnDefinition = regexp.MustCompile("(?m)^(  `[^`]+` [^ ]+) COLLATE (\\w+)")
)

// inheritTableCollation は、表の既定の照合順序を受け継いだ列の COLLATE を CREATE TABLE 文から外す。
// SHOW CREATE TABLE は、受け継いだ列にも COLLATE を表示する（既定の照合順序が文字集合の既定と違うとき）。
// それを流し直すと照合順序を明示した列になり、SHOW CREATE TABLE の表示が元と変わる。
// CHARACTER SET から書かれた列は、migration が明示した列なので残す。
func inheritTableCollation(ddl string) string {
	m := tableCollation.FindStringSubmatch(ddl)
	if m == nil {
		return ddl
	}
	return columnDefinition.ReplaceAllStringFunc(ddl, func(line string) string {
		sub := columnDefinition.FindStringSubmatch(line)
		if sub[2] != m[1] {
			return line
		}
		return sub[1]
	})
}

// readSnapshot は db の表・初期行・view・trigger を読み取る。
// 復元できない種類のオブジェクト（routine・event）があれば、黙って落とさずにエラーにする。
func readSnapshot(ctx context.Context, db *sql.DB) (*schemaSnapshot, error) {
	for _, q := range []string{
		"SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()",
		"SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()",
	} {
		var n int
		if err := db.QueryRowContext(ctx, q).Scan(&n); err != nil {
			return nil, fmt.Errorf("counting unsupported objects: %w", err)
		}
		if n != 0 {
			return nil, fmt.Errorf("schema snapshot does not support stored routines or events (%q returned %d)", q, n)
		}
	}
	snap := &schemaSnapshot{}
	tables, err := queryStrings(ctx, db, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME")
	if err != nil {
		return nil, err
	}
	for _, table := range tables {
		var ignored, ddl string
		if err := db.QueryRowContext(ctx, "SHOW CREATE TABLE `"+table+"`").Scan(&ignored, &ddl); err != nil {
			return nil, fmt.Errorf("reading CREATE TABLE %s: %w", table, err)
		}
		snap.tables = append(snap.tables, inheritTableCollation(ddl))
		rows, err := readRows(ctx, db, table)
		if err != nil {
			return nil, err
		}
		if len(rows.values) > 0 {
			snap.rows = append(snap.rows, rows)
		}
	}
	views, err := viewsInDependencyOrder(ctx, db)
	if err != nil {
		return nil, err
	}
	for _, view := range views {
		var ignored, ddl, charset, collation string
		if err := db.QueryRowContext(ctx, "SHOW CREATE VIEW `"+view+"`").Scan(&ignored, &ddl, &charset, &collation); err != nil {
			return nil, fmt.Errorf("reading CREATE VIEW %s: %w", view, err)
		}
		snap.views = append(snap.views, ddl)
	}
	triggers, err := queryStrings(ctx, db, "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER")
	if err != nil {
		return nil, err
	}
	for _, trigger := range triggers {
		var ignored, sqlMode, ddl, charset, collation, dbCollation string
		var created sql.NullTime
		if err := db.QueryRowContext(ctx, "SHOW CREATE TRIGGER `"+trigger+"`").Scan(&ignored, &sqlMode, &ddl, &charset, &collation, &dbCollation, &created); err != nil {
			return nil, fmt.Errorf("reading CREATE TRIGGER %s: %w", trigger, err)
		}
		snap.triggers = append(snap.triggers, ddl)
	}
	return snap, nil
}

// readRows は table の全行を、生成列を除いて読む。文字列型の値は文字列で持つ（[]byte のまま JSON 列へ入れると binary 文字集合で拒まれる）。
// 生成列は EXTRA の VIRTUAL GENERATED / STORED GENERATED で見分ける。式の既定値を持つ列（DEFAULT CURRENT_TIMESTAMP など）にも
// EXTRA に DEFAULT_GENERATED が付くが、値は行と一緒に写す（写さないと復元時の時刻で埋まる）。
func readRows(ctx context.Context, db *sql.DB, table string) (tableRows, error) {
	rows, err := db.QueryContext(ctx, `
		SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS
		WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
		  AND EXTRA NOT LIKE '%VIRTUAL GENERATED%' AND EXTRA NOT LIKE '%STORED GENERATED%'
		ORDER BY ORDINAL_POSITION`, table)
	if err != nil {
		return tableRows{}, fmt.Errorf("reading columns of %s: %w", table, err)
	}
	out := tableRows{table: table}
	var binary []bool
	for rows.Next() {
		var column, dataType string
		if err := rows.Scan(&column, &dataType); err != nil {
			_ = rows.Close()
			return tableRows{}, fmt.Errorf("scanning columns of %s: %w", table, err)
		}
		out.columns = append(out.columns, column)
		binary = append(binary, strings.Contains(dataType, "blob") || strings.Contains(dataType, "binary"))
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return tableRows{}, fmt.Errorf("reading columns of %s: %w", table, err)
	}
	quoted := make([]string, len(out.columns))
	for i, column := range out.columns {
		quoted[i] = "`" + column + "`"
	}
	data, err := db.QueryContext(ctx, "SELECT "+strings.Join(quoted, ", ")+" FROM `"+table+"`")
	if err != nil {
		return tableRows{}, fmt.Errorf("reading rows of %s: %w", table, err)
	}
	for data.Next() {
		values := make([]any, len(out.columns))
		ptrs := make([]any, len(values))
		for i := range values {
			ptrs[i] = &values[i]
		}
		if err := data.Scan(ptrs...); err != nil {
			_ = data.Close()
			return tableRows{}, fmt.Errorf("scanning rows of %s: %w", table, err)
		}
		for i, value := range values {
			if b, ok := value.([]byte); ok && !binary[i] {
				values[i] = string(b)
			}
		}
		out.values = append(out.values, values)
	}
	if err := errors.Join(data.Err(), data.Close()); err != nil {
		return tableRows{}, fmt.Errorf("reading rows of %s: %w", table, err)
	}
	return out, nil
}

// viewsInDependencyOrder は view を、参照する view より後になる順に返す。
func viewsInDependencyOrder(ctx context.Context, db *sql.DB) ([]string, error) {
	views, err := queryStrings(ctx, db, "SELECT TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME")
	if err != nil {
		return nil, err
	}
	isView := make(map[string]bool, len(views))
	for _, v := range views {
		isView[v] = true
	}
	deps := make(map[string][]string)
	rows, err := db.QueryContext(ctx, "SELECT VIEW_NAME, TABLE_NAME FROM information_schema.VIEW_TABLE_USAGE WHERE VIEW_SCHEMA = DATABASE() AND TABLE_SCHEMA = DATABASE()")
	if err != nil {
		return nil, fmt.Errorf("reading view dependencies: %w", err)
	}
	for rows.Next() {
		var view, table string
		if err := rows.Scan(&view, &table); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("scanning view dependencies: %w", err)
		}
		if isView[table] {
			deps[view] = append(deps[view], table)
		}
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return nil, fmt.Errorf("reading view dependencies: %w", err)
	}
	var ordered []string
	state := make(map[string]int) // 1: visiting, 2: done
	var visit func(string) error
	visit = func(v string) error {
		switch state[v] {
		case 1:
			return fmt.Errorf("view dependency cycle at %s", v)
		case 2:
			return nil
		}
		state[v] = 1
		for _, dep := range slices.Sorted(slices.Values(deps[v])) {
			if err := visit(dep); err != nil {
				return err
			}
		}
		state[v] = 2
		ordered = append(ordered, v)
		return nil
	}
	for _, v := range views {
		if err := visit(v); err != nil {
			return nil, err
		}
	}
	return ordered, nil
}

func queryStrings(ctx context.Context, db *sql.DB, query string) ([]string, error) {
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("querying %q: %w", query, err)
	}
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("scanning %q: %w", query, err)
		}
		out = append(out, s)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return nil, fmt.Errorf("querying %q: %w", query, err)
	}
	return out, nil
}

// apply は snap を、空の DB（databaseDSN が指す）に流す。FOREIGN_KEY_CHECKS を切った専用のプールで流し、
// 流し終えたらプールを閉じる（テストに渡すプールへ設定を持ち越さない）。
func (snap *schemaSnapshot) apply(ctx context.Context, databaseDSN string) error {
	pool, err := mysqldb.OpenPool(ctx, databaseDSN)
	if err != nil {
		return fmt.Errorf("opening MySQL pool to build from snapshot: %w", err)
	}
	conn, err := pool.Conn(ctx)
	if err != nil {
		return errors.Join(fmt.Errorf("checking out connection to build from snapshot: %w", err), pool.Close())
	}
	applyErr := snap.applyOn(ctx, conn)
	return errors.Join(applyErr, conn.Close(), pool.Close())
}

func (snap *schemaSnapshot) applyOn(ctx context.Context, conn *sql.Conn) error {
	if _, err := conn.ExecContext(ctx, "SET SESSION FOREIGN_KEY_CHECKS = 0"); err != nil {
		return fmt.Errorf("disabling foreign key checks: %w", err)
	}
	for _, ddl := range snap.tables {
		if _, err := conn.ExecContext(ctx, ddl); err != nil {
			return fmt.Errorf("creating table from snapshot: %w", err)
		}
	}
	// 初期行は trigger より先に入れる。migration の時点で trigger が作った行（通知など）はスナップショットの行に含まれるので、
	// trigger の後に入れると同じ行をもう一度作る（TestSnapshotInsertsRowsBeforeTriggers）。
	for _, rows := range snap.rows {
		quoted := make([]string, len(rows.columns))
		marks := make([]string, len(rows.columns))
		for i, column := range rows.columns {
			quoted[i] = "`" + column + "`"
			marks[i] = "?"
		}
		stmt := "INSERT INTO `" + rows.table + "` (" + strings.Join(quoted, ", ") + ") VALUES (" + strings.Join(marks, ", ") + ")"
		for _, values := range rows.values {
			if _, err := conn.ExecContext(ctx, stmt, values...); err != nil {
				return fmt.Errorf("inserting initial row into %s: %w", rows.table, err)
			}
		}
	}
	for _, ddl := range snap.views {
		if _, err := conn.ExecContext(ctx, ddl); err != nil {
			return fmt.Errorf("creating view from snapshot: %w", err)
		}
	}
	for _, ddl := range snap.triggers {
		if _, err := conn.ExecContext(ctx, ddl); err != nil {
			return fmt.Errorf("creating trigger from snapshot: %w", err)
		}
	}
	if _, err := conn.ExecContext(ctx, "SET SESSION FOREIGN_KEY_CHECKS = 1"); err != nil {
		return fmt.Errorf("re-enabling foreign key checks: %w", err)
	}
	return nil
}
