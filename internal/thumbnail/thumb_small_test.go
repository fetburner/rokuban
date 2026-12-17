package thumbnail

import (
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
		variant     smallThumbnailVariant
		generation  int64
		wantRelPath string
	}{
		{"first generation keeps the bare name", 42, smallThumbnailVariants[0], 0, "thumbnails/42_small.jpg"},
		{"regenerated generation gets a suffix", 42, smallThumbnailVariants[0], 3, "thumbnails/42_small.g3.jpg"},
		{"row variant has its own name", 42, smallThumbnailVariants[1], 0, "thumbnails/42_xsmall.jpg"},
		{"regenerated row variant gets a suffix", 42, smallThumbnailVariants[1], 3, "thumbnails/42_xsmall.g3.jpg"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := smallThumbnailRelPath(tt.recordingID, tt.variant, tt.generation); got != tt.wantRelPath {
				t.Fatalf("smallThumbnailRelPath(%d, %s, %d) = %q, want %q", tt.recordingID, tt.variant.kind, tt.generation, got, tt.wantRelPath)
			}
		})
	}
}

// smallThumbnailFixture は ffmpeg の白一色の入力 JPEG を作る。白は余白（黒）と区別でき、
// 寸法と余白の検査だけに使う（圧縮の大きさは docs の測定値で見る。実写の代わりにはしない）。
func smallThumbnailFixture(t *testing.T, dir, size string) string {
	t.Helper()
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		// CI で ffmpeg の導入が壊れたときに、寸法の判定が黙って skip に戻らないようにする。
		if os.Getenv("ROKUBAN_REQUIRE_FFMPEG") != "" {
			t.Fatalf("ffmpeg not in PATH but ROKUBAN_REQUIRE_FFMPEG is set: %v", err)
		}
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

// TestSmallThumbnail_ResizesKeepingAspectWithoutUpscaling は、縦横比を保って各版の枠（672×378 と 256×144）以内へ縮小し、
// 余白を足さず、入力より大きくしないことを確かめる。出力の寸法そのものを見る（余白を足すと寸法が枠に揃う）。
func TestSmallThumbnail_ResizesKeepingAspectWithoutUpscaling(t *testing.T) {
	dir := t.TempDir()
	w := &SmallThumbnailWorker{FFmpeg: ""}
	small, xsmall := smallThumbnailVariants[0], smallThumbnailVariants[1]
	tests := []struct {
		name    string
		variant smallThumbnailVariant
		size    string
		wantW   int
		wantH   int
	}{
		{"16:9 full HD fills the box", small, "1920x1080", 672, 378},
		{"4:3 HD keeps 4:3 with no padding", small, "1440x1080", 504, 378},
		{"3:2 SD keeps 3:2 with no padding", small, "720x480", 567, 378},
		{"small source is not upscaled", small, "160x90", 160, 90},
		{"row variant: 16:9 full HD fills the box", xsmall, "1920x1080", 256, 144},
		{"row variant: 4:3 HD keeps 4:3 with no padding", xsmall, "1440x1080", 192, 144},
		{"row variant: small source is not upscaled", xsmall, "160x90", 160, 90},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := smallThumbnailFixture(t, dir, tt.size)
			out := filepath.Join(dir, "out-"+tt.variant.kind+"-"+tt.size+".jpg")
			if err := w.resize(context.Background(), tt.variant, in, out); err != nil {
				t.Fatalf("resize: %v", err)
			}
			img := decodeSmallThumbnail(t, out)
			if got := img.Bounds().Size(); got.X != tt.wantW || got.Y != tt.wantH {
				t.Fatalf("size = %dx%d, want %dx%d", got.X, got.Y, tt.wantW, tt.wantH)
			}
		})
	}
}

// TestSmallThumbnail_ReconcileEnqueuesEachCandidateOnItsTargetStore は reconcile が候補を、候補の Store
// （FS の投入先）のジョブへ送り、入力の置き場（InputStore）と本体の rel_path と世代を引数に載せることを確かめる。
// 入力が S3 の置き場にあっても、投入先は FS の置き場である。どの置き場も引けない候補は SQL が返さないので、ここには来ない。
func TestSmallThumbnail_ReconcileEnqueuesEachCandidateOnItsTargetStore(t *testing.T) {
	media := &fakeSmallCandidates{
		candidates: []store.SmallThumbnailCandidate{
			{RecordingID: 7, RelPath: "thumbnails/7.g2.jpg", SourceGeneration: 2, InputStore: "primary", Store: "primary"},
			{RecordingID: 8, RelPath: "thumbnails/8.jpg", SourceGeneration: 0, InputStore: "s3-derived", Store: "osaka"},
		},
	}
	enq := jobqfaketest.NewRecordingEnqueuer()
	w := &ThumbnailReconcileWorker{Enqueuer: enq, Media: media}

	failed, _, _, done, listed := w.enqueueMissingSmallThumbnails(context.Background(), 100, 0, false, nil)
	if failed != 0 || !done || !listed {
		t.Fatalf("enqueueMissingSmallThumbnails = (failed=%d, done=%v, listed=%v), want (0, true, true)", failed, done, listed)
	}
	got := recordedArgs[jobs.SmallThumbnailJobArgs](t, enq.CallsOfKind("thumb_small"))
	want := []jobs.SmallThumbnailJobArgs{
		{RecordingID: 7, Store: "primary", InputStore: "primary", RelPath: "thumbnails/7.g2.jpg", SourceGeneration: 2},
		{RecordingID: 8, Store: "osaka", InputStore: "s3-derived", RelPath: "thumbnails/8.jpg", SourceGeneration: 0},
	}
	if len(got) != len(want) {
		t.Fatalf("enqueued %d jobs, want %d: %+v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("enqueued[%d] = %+v, want %+v", i, got[i], want[i])
		}
	}
}

// fakeSmallCandidates は reconcile の小さいサムネイル窓だけを実装する。他の契約は nil のまま使わない。
type fakeSmallCandidates struct {
	store.ThumbnailReconcileMedia
	candidates []store.SmallThumbnailCandidate
}

func (f *fakeSmallCandidates) ListMissingSmallThumbnailRecordings(context.Context, store.MediaReconcilePage) ([]store.SmallThumbnailCandidate, error) {
	return f.candidates, nil
}
