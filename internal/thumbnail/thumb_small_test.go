package thumbnail

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	jobqfaketest "github.com/fetburner/rokuban/internal/jobq/jobqfake/testutil"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/store"
)

func TestSmallThumbnailRelPath(t *testing.T) {
	tests := []struct {
		name        string
		recordingID int64
		generation  int64
		wantRelPath string
	}{
		{"first generation keeps the bare name", 42, 0, "thumbnails/42_small.jpg"},
		{"regenerated generation gets a suffix", 42, 3, "thumbnails/42_small.g3.jpg"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := smallThumbnailRelPath(tt.recordingID, tt.generation); got != tt.wantRelPath {
				t.Fatalf("smallThumbnailRelPath(%d, %d) = %q, want %q", tt.recordingID, tt.generation, got, tt.wantRelPath)
			}
		})
	}
}

// smallThumbnailFixture は ffmpeg の白一色の入力 JPEG を作る。白は余白（黒）と区別でき、
// 寸法と余白の検査だけに使う（圧縮の大きさは docs の測定値で見る。実写の代わりにはしない）。
func smallThumbnailFixture(t *testing.T, dir, size string) string {
	t.Helper()
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is not installed")
	}
	out := filepath.Join(dir, "src-"+size+".jpg")
	cmd := exec.Command("ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=white:size="+size+":rate=1", "-frames:v", "1", out)
	if msg, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("generating %s fixture: %v: %s", size, err, msg)
	}
	return out
}

func decodeSmallThumbnail(t *testing.T, path string) image.Image {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	img, err := jpeg.Decode(f)
	if err != nil {
		t.Fatalf("decoding small thumbnail: %v", err)
	}
	return img
}

// TestSmallThumbnail_ResizesTo320x180WithoutUpscaling は縮小の ffmpeg 引数を、実際の ffmpeg で確かめる。
// 出力は常に 320×180 で、入力が枠より小さい（SD の 160×90）ときは拡大せず黒で余白を埋める。
// 拡大していれば左上の角は白（映像の色）になる。16:9 の全画面入力は角まで白のまま。
func TestSmallThumbnail_ResizesTo320x180WithoutUpscaling(t *testing.T) {
	dir := t.TempDir()
	w := &SmallThumbnailWorker{FFmpeg: ""}
	tests := []struct {
		name      string
		size      string
		wantBlack bool // 左上の角が黒（余白）であること
	}{
		{"full HD keeps the frame inside the box", "1920x1080", false},
		{"4:3 source is pillarboxed", "1440x1080", true},
		{"SD source is not upscaled", "160x90", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := smallThumbnailFixture(t, dir, tt.size)
			out := filepath.Join(dir, "out-"+tt.size+".jpg")
			if err := w.resizeSmall(context.Background(), in, out); err != nil {
				t.Fatalf("resizeSmall: %v", err)
			}
			img := decodeSmallThumbnail(t, out)
			if got := img.Bounds().Size(); got.X != 320 || got.Y != 180 {
				t.Fatalf("size = %dx%d, want 320x180", got.X, got.Y)
			}
			r, g, b, _ := img.At(2, 2).RGBA()
			// JPEG の圧縮で完全な 0 にはならないので、輝度の閾値で黒を判定する。
			dark := r>>8 < 24 && g>>8 < 24 && b>>8 < 24
			if dark != tt.wantBlack {
				t.Fatalf("top-left corner dark = %v, want %v (upscaled or padding missing)", dark, tt.wantBlack)
			}
		})
	}
}

// TestSmallThumbnail_ReconcileEnqueuesCandidatesWithSourceAndOriginalStore は reconcile が候補を
// 原本の置き場のジョブへ送り、本体の rel_path と SHA-256 を引数に載せることを確かめる。
// 原本の置き場が無い候補は投入しない（errNoActiveOriginal として失敗に数える）。
func TestSmallThumbnail_ReconcileEnqueuesCandidatesWithSourceAndOriginalStore(t *testing.T) {
	sum := bytes.Repeat([]byte{0xab}, 32)
	media := &fakeSmallCandidates{
		candidates: []store.SmallThumbnailCandidate{
			{RecordingID: 7, RelPath: "thumbnails/7.g2.jpg", SourceSHA256: sum},
			{RecordingID: 8, RelPath: "thumbnails/8.jpg", SourceSHA256: sum},
		},
		originals: map[int64]string{7: "primary"}, // 8 は原本の置き場が無い
	}
	enq := jobqfaketest.NewRecordingEnqueuer()
	w := &ThumbnailReconcileWorker{Enqueuer: enq, Media: media}

	failed, _, _, done, listed := w.enqueueMissingSmallThumbnails(context.Background(), 100, 0, false, nil)
	if failed != 1 || !done || !listed {
		t.Fatalf("enqueueMissingSmallThumbnails = (failed=%d, done=%v, listed=%v), want (1, true, true)", failed, done, listed)
	}
	got := recordedArgs[jobs.SmallThumbnailJobArgs](t, enq.CallsOfKind("thumb_small"))
	want := []jobs.SmallThumbnailJobArgs{{RecordingID: 7, Store: "primary", RelPath: "thumbnails/7.g2.jpg", SourceSHA256: sum}}
	if len(got) != len(want) || got[0].RecordingID != want[0].RecordingID || got[0].Store != want[0].Store ||
		got[0].RelPath != want[0].RelPath || !bytes.Equal(got[0].SourceSHA256, want[0].SourceSHA256) {
		t.Fatalf("enqueued = %+v, want %+v", got, want)
	}
}

// fakeSmallCandidates は reconcile の小さいサムネイル窓だけを実装する。他の契約は nil のまま使わない。
type fakeSmallCandidates struct {
	store.ThumbnailReconcileMedia
	candidates []store.SmallThumbnailCandidate
	originals  map[int64]string
}

func (f *fakeSmallCandidates) ListMissingSmallThumbnailRecordings(context.Context, store.MediaReconcilePage) ([]store.SmallThumbnailCandidate, error) {
	return f.candidates, nil
}

func (f *fakeSmallCandidates) OriginalStores(context.Context, []int64) (map[int64]string, error) {
	return f.originals, nil
}
