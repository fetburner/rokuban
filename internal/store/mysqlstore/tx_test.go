package mysqlstore

import (
	"context"
	"database/sql"
	"errors"
	"runtime"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mysqltest"
)

type txHelperRunner func(context.Context, *sql.DB, func(*sql.Tx) error) error

type txHelperCase struct {
	name              string
	run               txHelperRunner
	writeBeforeUnwind bool
}

type txHelperUnwindResult struct {
	err         error
	panicValue  any
	returned    bool
	reachedExit bool
}

func txHelperCases() []txHelperCase {
	return []txHelperCase{
		{name: "runTx", run: runTx, writeBeforeUnwind: true},
		{name: "runSnapshotTx", run: runSnapshotTx},
	}
}

func TestTxHelpersRollbackAfterPanic(t *testing.T) {
	for _, tc := range txHelperCases() {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			testTxHelperRollbackAfterUnwind(t, tc, true)
		})
	}
}

func TestTxHelpersRollbackAfterGoexit(t *testing.T) {
	for _, tc := range txHelperCases() {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			testTxHelperRollbackAfterUnwind(t, tc, false)
		})
	}
}

func testTxHelperRollbackAfterUnwind(t *testing.T, tc txHelperCase, panicCallback bool) {
	t.Helper()
	db := mysqltest.SetupDB(t)
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(t.Context(), `CREATE TABLE tx_unwind_probe (id INT PRIMARY KEY) ENGINE=InnoDB`); err != nil {
		t.Fatalf("creating probe table: %v", err)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT INTO tx_unwind_probe (id) VALUES (1)`); err != nil {
		t.Fatalf("seeding probe table: %v", err)
	}

	var capturedTx *sql.Tx
	var txConnID uint64
	t.Cleanup(func() {
		if capturedTx != nil {
			if err := capturedTx.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) {
				t.Errorf("releasing transaction after rollback assertion: %v", err)
			}
		}
	})

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	result := txHelperUnwindResult{}
	done := make(chan struct{})
	callback := func(tx *sql.Tx) error {
		capturedTx = tx
		if err := tx.QueryRowContext(ctx, `SELECT CONNECTION_ID()`).Scan(&txConnID); err != nil {
			return err
		}
		if tc.writeBeforeUnwind {
			if _, err := tx.ExecContext(ctx, `INSERT INTO tx_unwind_probe (id) VALUES (2)`); err != nil {
				return err
			}
		} else {
			var readID int
			if err := tx.QueryRowContext(ctx, `SELECT id FROM tx_unwind_probe WHERE id = 1`).Scan(&readID); err != nil {
				return err
			}
			if readID != 1 {
				return errors.New("snapshot did not read the seeded row")
			}
		}
		result.reachedExit = true
		if panicCallback {
			panic("transaction helper callback panic")
		}
		runtime.Goexit()
		return nil
	}
	go func() {
		defer close(done)
		defer func() { result.panicValue = recover() }()
		result.err = tc.run(ctx, db, callback)
		result.returned = true
	}()
	select {
	case <-done:
	case <-ctx.Done():
		<-done
		t.Fatalf("transaction helper did not finish after callback unwind: %v", ctx.Err())
	}
	if panicCallback {
		if result.panicValue != "transaction helper callback panic" {
			t.Fatalf("transaction helper panic = %v, want callback panic", result.panicValue)
		}
	} else if result.panicValue != nil {
		t.Fatalf("transaction helper panic after Goexit = %v, want none", result.panicValue)
	}
	if result.returned {
		t.Fatalf("transaction helper returned before callback unwind: %v", result.err)
	}
	if !result.reachedExit {
		t.Fatalf("callback returned before panic or Goexit: %v", result.err)
	}
	if result.err != nil {
		t.Fatalf("transaction helper error after callback unwind = %v", result.err)
	}
	if err := ctx.Err(); err != nil {
		t.Fatalf("transaction context is not live after callback unwind: %v", err)
	}
	if inUse := db.Stats().InUse; inUse != 0 {
		t.Fatalf("MySQL connections in use after transaction helper unwind = %d, want 0", inUse)
	}

	var ignored int
	if err := capturedTx.QueryRowContext(ctx, `SELECT 1`).Scan(&ignored); !errors.Is(err, sql.ErrTxDone) {
		t.Fatalf("transaction operation after unwind error = %v, want sql.ErrTxDone", err)
	}
	var helperConnID uint64
	err := runTx(ctx, db, func(tx *sql.Tx) error {
		if err := tx.QueryRowContext(ctx, `SELECT CONNECTION_ID()`).Scan(&helperConnID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO tx_unwind_probe (id) VALUES (3)`)
		return err
	})
	if err != nil {
		t.Fatalf("write helper could not use the connection after transaction helper unwind: %v", err)
	}
	if helperConnID != txConnID {
		t.Fatalf("write helper connection ID = %d, want transaction connection %d", helperConnID, txConnID)
	}
	var firstRowCount int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM tx_unwind_probe WHERE id = 1`).Scan(&firstRowCount); err != nil {
		t.Fatalf("checking the seeded row: %v", err)
	}
	if firstRowCount != 1 {
		t.Fatalf("seeded row count after unwind = %d, want 1", firstRowCount)
	}
	var unwoundRowCount int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM tx_unwind_probe WHERE id = 2`).Scan(&unwoundRowCount); err != nil {
		t.Fatalf("checking the row before unwind: %v", err)
	}
	if unwoundRowCount != 0 {
		t.Fatalf("writes before unwind persisted: count = %d, want 0", unwoundRowCount)
	}
	var helperRowCount int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM tx_unwind_probe WHERE id = 3`).Scan(&helperRowCount); err != nil {
		t.Fatalf("checking the write helper row: %v", err)
	}
	if helperRowCount != 1 {
		t.Fatalf("write helper row count = %d, want 1", helperRowCount)
	}
}
