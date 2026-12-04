package mysqltest

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"sync"
	"time"
)

// 計測専用（#2412）。マージしない。各テスト用 DB の作成開始・渡した時刻・後始末の開始・終了を記録する。

var (
	ciTraceMu    sync.Mutex
	ciTraceLines []string
)

func recordCITrace(test string, start, ready, cleanup, end time.Time) {
	b, _ := json.Marshal(map[string]any{
		"pid": os.Getpid(), "test": test,
		"start": start.UnixNano(), "created": start.UnixNano(), "opened": start.UnixNano(), "migrated": ready.UnixNano(),
		"ready": ready.UnixNano(), "cleanup": cleanup.UnixNano(), "end": end.UnixNano(), "mig": map[string]int{},
	})
	ciTraceMu.Lock()
	ciTraceLines = append(ciTraceLines, string(b))
	ciTraceMu.Unlock()
}

// DumpCITrace は計測専用。記録した行を TRACE を前置して w に書く。
func DumpCITrace(w io.Writer) {
	ciTraceMu.Lock()
	defer ciTraceMu.Unlock()
	for _, line := range ciTraceLines {
		_, _ = fmt.Fprintln(w, "TRACE", line)
	}
}
