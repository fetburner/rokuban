package ingest

import (
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mirakc"
)

// このファイルは worker・DB・メディアサービスを起動せず、決定的な待ち時間と job timeout を検査する。
// worker と外部資源の挙動は ingest の統合テストで検査する。
// ローカル実行: go test -race ./internal/ingest -run 'TestIngest(SHA256Wait|Worker_TimeoutFitsBeforeRescue)'

func TestIngestSHA256WaitFor(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		name string
		size int64
		want time.Duration
	}{
		{"unknown or empty uses the floor", 0, 10 * time.Second},
		{"small file uses the floor", 7_800_000 * 5, 10 * time.Second},
		{"just above the floor", 7_800_000 * 11, 11 * time.Second},
		{"rounds up", 7_800_000*11 + 1, 12 * time.Second},
		{"terrestrial 30 min", 3_800_000_000, 488 * time.Second},
		{"BS 2 h", 20_000_000_000, 2565 * time.Second},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := ingestSHA256WaitFor(tt.size, ingestSHA256BytesPerSecondDefault); got != tt.want {
				t.Errorf("ingestSHA256WaitFor(%d) = %s, want %s", tt.size, got, tt.want)
			}
		})
	}
}

func TestIngestSHA256WaitDeadline(t *testing.T) {
	now := time.Date(2026, time.October, 8, 12, 0, 0, 0, time.UTC)
	tempModTime := now.Add(-2 * time.Hour)
	pastEndTime := mirakc.Milliseconds(now.Add(-time.Minute))
	futureEndTime := mirakc.Milliseconds(now.Add(time.Minute))
	zeroEndTime := mirakc.Milliseconds(time.Time{})
	for _, tt := range []struct {
		name    string
		endTime *mirakc.Milliseconds
		want    time.Time
	}{
		{name: "uses recording end time", endTime: &pastEndTime, want: pastEndTime.Time().Add(12 * time.Second)},
		{name: "missing end time uses temp mtime", want: tempModTime.Add(12 * time.Second)},
		{name: "future end time uses temp mtime", endTime: &futureEndTime, want: tempModTime.Add(12 * time.Second)},
		{name: "zero end time uses temp mtime", endTime: &zeroEndTime, want: tempModTime.Add(12 * time.Second)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := ingestSHA256WaitDeadline(1200, 100, tt.endTime, tempModTime, now); !got.Equal(tt.want) {
				t.Errorf("ingestSHA256WaitDeadline() = %s, want %s", got, tt.want)
			}
		})
	}
}

// 区切り + 処理余白の上限は River の既定 JobTimeout より長く、rescue 待ちより短い。
func TestIngestWorker_TimeoutFitsBeforeRescue(t *testing.T) {
	t.Parallel()
	args := jobs.IngestJobArgs{}
	got := args.Spec().Timeout(args)
	if got != 5*time.Minute {
		t.Errorf("Timeout() = %v, want 5m", got)
	}
	if got := (&IngestWorker{}).dependencies().transferSlice; got != 4*time.Minute {
		t.Errorf("ingest transfer slice = %v, want 4m", got)
	}
}
