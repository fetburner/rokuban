package mysqlstore

import (
	"fmt"
	"os"
	"testing"

	"github.com/fetburner/rokuban/internal/mysqltest"
)

// TestMain は計測専用（#2412）。マージしない。全テストの後に DB ごとの時刻を出し、
// go test が出力を表示するよう、テストが通っても失敗で終える。
func TestMain(m *testing.M) {
	code := m.Run()
	mysqltest.DumpCITrace(os.Stdout)
	fmt.Println("TRACE-END tests exit code", code)
	os.Exit(1)
}
