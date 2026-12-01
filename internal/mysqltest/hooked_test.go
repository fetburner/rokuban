package mysqltest

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"testing"
)

// fakeRows は RowsColumnScanner を実装しない内側の結果である。
type fakeRows struct {
	closes int
	nexts  int
}

func (r *fakeRows) Columns() []string { return []string{"c"} }

func (r *fakeRows) Close() error {
	r.closes++
	return nil
}

func (r *fakeRows) Next(dest []driver.Value) error {
	r.nexts++
	return io.EOF
}

// fakeColumnRows は RowsColumnScanner を実装する内側の結果である。1 行だけを返し、
// 転送された NextRow と ScanColumn の呼び出しを数える。
type fakeColumnRows struct {
	fakeRows
	nextRows  int
	scanIndex int
}

func (r *fakeColumnRows) NextRow() error {
	r.nextRows++
	if r.nextRows > 1 {
		return io.EOF
	}
	return nil
}

func (r *fakeColumnRows) ScanColumn(scanCtx driver.ScanContext, index int, dest any) error {
	r.scanIndex = index
	return sql.ConvertAssign(scanCtx, dest, int64(42))
}

// fakeDriver は接続を connector 経由でしか使わないので、Open は呼ばれない。
type fakeDriver struct{}

func (fakeDriver) Open(string) (driver.Conn, error) {
	return nil, errors.New("fakeDriver is only used through its connector")
}

// fakeConnector は rows を返すだけの接続を作る。
type fakeConnector struct {
	rows *fakeColumnRows
}

func (c fakeConnector) Connect(context.Context) (driver.Conn, error) {
	return fakeConn(c), nil
}

func (c fakeConnector) Driver() driver.Driver { return fakeDriver{} }

// fakeConn は driver.QueryerContext を実装し、どの問い合わせにも rows を返す。
type fakeConn struct {
	rows *fakeColumnRows
}

func (c fakeConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("fakeConn: Prepare is not used")
}

func (c fakeConn) Close() error { return nil }

func (c fakeConn) Begin() (driver.Tx, error) {
	return nil, errors.New("fakeConn: Begin is not used")
}

func (c fakeConn) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	return c.rows, nil
}

// newTestHook は armed 済みの hook を返す。fn の呼び出し回数を *calls に数える。
func newTestHook(calls *int) *selectHook {
	h := &selectHook{fn: func() { *calls++ }}
	h.armed.Store(true)
	return h
}

// database/sql が hook 付きプールで SELECT を読むとき、RowsColumnScanner の経路を通ることを検査する。
// 経路を壊すと（転送の分岐を外すと）database/sql は Next を呼び、行を 1 つも読めずに落ちる。
func TestDatabaseSQLReadsSelectThroughColumnScanner(t *testing.T) {
	inner := &fakeColumnRows{}
	calls := 0
	db := sql.OpenDB(&hookConnector{inner: fakeConnector{rows: inner}, hook: newTestHook(&calls)})
	defer func() {
		if err := db.Close(); err != nil {
			t.Errorf("closing fake pool: %v", err)
		}
	}()

	rows, err := db.QueryContext(context.Background(), "SELECT 42")
	if err != nil {
		t.Fatalf("QueryContext: %v", err)
	}
	if !rows.Next() {
		t.Fatalf("Next = false (err %v), want the row from NextRow", rows.Err())
	}
	var v int64
	if err := rows.Scan(&v); err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if rows.Next() {
		t.Errorf("second Next = true, want false after the one row")
	}
	if err := rows.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	if v != 42 {
		t.Errorf("Scan = %d, want 42 from ScanColumn", v)
	}
	if inner.nextRows != 2 {
		t.Errorf("NextRow called %d times, want 2 (one row, then io.EOF)", inner.nextRows)
	}
	if inner.scanIndex != 0 {
		t.Errorf("ScanColumn index = %d, want 0", inner.scanIndex)
	}
	if inner.nexts != 0 {
		t.Errorf("inner Next called %d times, want 0 when the rows implement RowsColumnScanner", inner.nexts)
	}
	if inner.closes != 1 {
		t.Errorf("inner Close called %d times, want 1", inner.closes)
	}
	if calls != 1 {
		t.Errorf("hook called %d times after Close, want 1", calls)
	}
}

func TestWrapRowsWithoutColumnScannerKeepsNext(t *testing.T) {
	inner := &fakeRows{}
	calls := 0
	rows := wrapRows(inner, "SELECT 1", newTestHook(&calls))

	if _, ok := rows.(driver.RowsColumnScanner); ok {
		t.Fatalf("wrapRows of a plain driver.Rows = %T, must not implement driver.RowsColumnScanner", rows)
	}
	if err := rows.Next(make([]driver.Value, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("Next = %v, want io.EOF forwarded from the inner rows", err)
	}
	if inner.nexts != 1 {
		t.Errorf("inner Next called %d times, want 1", inner.nexts)
	}
	if err := rows.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if inner.closes != 1 || calls != 1 {
		t.Errorf("after Close: inner closes %d, hook calls %d, want 1 and 1", inner.closes, calls)
	}
}

func TestWrapRowsLeavesNonSelectUnwrapped(t *testing.T) {
	calls := 0
	hook := newTestHook(&calls)

	plain := &fakeRows{}
	if got := wrapRows(plain, "UPDATE t SET a = 1", hook); got != driver.Rows(plain) {
		t.Errorf("wrapRows of a non-SELECT plain rows = %T, want the inner rows unchanged", got)
	}
	column := &fakeColumnRows{}
	if got := wrapRows(column, "UPDATE t SET a = 1", hook); got != driver.Rows(column) {
		t.Errorf("wrapRows of a non-SELECT column scanner = %T, want the inner rows unchanged", got)
	}
}
