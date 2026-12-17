package thumbnail

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/fetburner/rokuban/internal/ffargs"
	"github.com/fetburner/rokuban/internal/fsink"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediaexec"
	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/storemarker"
)

// 小さい版の形（どちらも固定。設定キーは設けない）。JPEG の品質はどちらも -q:v 4 で、縦横比を保ち、
// 枠の外へ余白を足さない。入力が枠より小さいときは拡大しない。値の根拠は docs/storage/contract.md のサムネイルの節。
//
//	thumb_sm: 最大 672×378。672 は、表示幅の最大（1280 幅の録画カードで約 326px）を DPR 2 で拡大せずに賄う最小の 16:9 の幅。
//	thumb_xs: 最大 256×144。録画一覧の行（約 86px）を DPR 2.97 まで、幅 80px の枠を DPR 3.2 まで、系列の一覧の行（112px）を DPR 2.28 まで賄う。
const smallThumbnailQuality = "4"

// smallThumbnailVariant は 1 種類の小さい版の作り方である。
type smallThumbnailVariant struct {
	kind string
	// filter は入力を枠以内へ縮小する。縦横比は保つので、16:9 なら枠いっぱい、4:3 なら幅が縮む（余白は足さない）。
	filter string
	// fileSuffix は rel_path の録画 ID の後ろに付ける名前（例 thumbnails/12_small.jpg）。
	fileSuffix string
}

// smallThumbnailVariants は 1 つのジョブが作る小さい版を、作る順に並べる。
var smallThumbnailVariants = []smallThumbnailVariant{
	{
		kind:       store.AssetKindThumbSmall,
		filter:     "scale='min(672,iw)':'min(378,ih)':force_original_aspect_ratio=decrease:flags=lanczos,setsar=1",
		fileSuffix: "_small",
	},
	{
		kind:       store.AssetKindThumbXSmall,
		filter:     "scale='min(256,iw)':'min(144,ih)':force_original_aspect_ratio=decrease:flags=lanczos,setsar=1",
		fileSuffix: "_xsmall",
	},
}

// SmallThumbnailWorker は派生の置き場にある本体サムネイルを縮小して、thumb_sm と thumb_xs として公開する。
//
// 入力は本体サムネイルの JPEG だけで、原本は読まない。入力は args.Store の置き場から
// InputObjects で読み、その置き場の名前は投入側（本体のコピーがある置き場）が決める。
// 本体は SAR を焼き込み済みなので、縮小で縦横比を壊さないよう scale は枠に収める指定にする。
//
// 同じコマかどうかは、縮小元の本体の世代（derived_generation）で判定する。本体は作り直すたびに
// 新しい世代を予約するので、世代が違えばその小さい版は古いコマになる。
//
// 投入は ThumbnailReconcileWorker が行う。失敗したら scratch を捨てて次の定期パスに任せる。
type SmallThumbnailWorker struct {
	Media         store.SmallThumbnailMedia
	DerivedTarget *mediapublish.DerivedPublishTarget
	// InputObjects は本体サムネイルのコピーを読み取れる置き場を名前で引く（ThumbnailWorker と同じ）。
	InputObjects map[string]objstore.Store
	Mount        storemarker.MountedStore
	ScratchDir   string
	FFmpeg       string
	// variants は作る小さい版を絞る。nil なら smallThumbnailVariants のすべてを作る（テストで片方だけ作るときに使う）。
	variants []smallThumbnailVariant
}

// Work は thumb_small ジョブを実行する。1 つのジョブが thumb_sm と thumb_xs の両方を作る。
//
// レベルトリガー: kind ごとに、同じ本体から作った active な小さい版が既にあれば作らない。両方あれば成功扱いで終える。
// 本体の行が無い・ごみ箱・削除済みなら、再試行しても埋まらないので成功扱いで終える。
func (w *SmallThumbnailWorker) Work(ctx context.Context, args jobs.SmallThumbnailJobArgs) error {
	recordingID := args.RecordingID
	log := slog.With("recording_id", recordingID, "job", "thumb_small")
	if err := w.Mount.RequireMarker("starting small thumbnail generation"); err != nil {
		return err
	}
	if w.DerivedTarget == nil || w.DerivedTarget.Objects() == nil {
		return fmt.Errorf("derived publish target is required")
	}

	variants := w.variants
	if variants == nil {
		variants = smallThumbnailVariants
	}
	var missing []smallThumbnailVariant
	for _, variant := range variants {
		has, err := w.Media.HasActiveSmallThumbnailForSource(ctx, recordingID, args.SourceGeneration, variant.kind)
		if err != nil {
			return fmt.Errorf("checking existing %s: %w", variant.kind, err)
		}
		if has {
			log.Info("thumb_small: already committed for this thumbnail generation, skipping", "kind", variant.kind)
			continue
		}
		missing = append(missing, variant)
	}
	if len(missing) == 0 {
		return nil
	}

	scratchDir, err := fsink.NewScratchDir(w.ScratchDir, "thumb_small", fmt.Sprintf("%d-", recordingID))
	if err != nil {
		return fmt.Errorf("creating scratch dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(scratchDir) }()

	inputPath, err := w.fetchSource(ctx, args.InputStore, args.RelPath, scratchDir)
	if err != nil {
		return fmt.Errorf("reading source thumbnail: %w", err)
	}
	for _, variant := range missing {
		if err := w.publishVariant(ctx, log, args, variant, inputPath, scratchDir); err != nil {
			return err
		}
	}
	return nil
}

// publishVariant は 1 種類の小さい版を縮小して公開する。本体が作り直された・既に公開済みなら何もしない。
func (w *SmallThumbnailWorker) publishVariant(ctx context.Context, log *slog.Logger, args jobs.SmallThumbnailJobArgs,
	variant smallThumbnailVariant, inputPath, scratchDir string) error {
	recordingID := args.RecordingID
	generation, found, err := w.Media.GetDerivedMediaAssetGeneration(ctx, recordingID, variant.kind)
	if err != nil {
		return fmt.Errorf("loading %s generation: %w", variant.kind, err)
	}
	if found {
		generation++
	}
	relPath, generation, err := w.nextUnusedRelPath(ctx, recordingID, variant, generation)
	if err != nil {
		return fmt.Errorf("choosing %s path: %w", variant.kind, err)
	}

	outputPath := filepath.Join(scratchDir, variant.kind+".jpg")
	if err := w.resize(ctx, variant, inputPath, outputPath); err != nil {
		return fmt.Errorf("resizing %s: %w", variant.kind, err)
	}
	info, err := os.Stat(outputPath)
	if err != nil {
		return fmt.Errorf("stat scratch %s: %w", variant.kind, err)
	}
	if info.Size() == 0 {
		return fmt.Errorf("scratch %s is empty", variant.kind)
	}

	pending := store.PendingMediaAssetCopy{
		RecordingID: recordingID, Kind: variant.kind, RelPath: relPath,
		DerivedGeneration: generation, ReserveNewGeneration: true,
	}
	size, published, err := mediapublish.PublishGeneratedObject(ctx, w.DerivedTarget, pending, outputPath, mediapublish.ObjectContentType(relPath), false,
		func(operation string) error {
			return w.Mount.RequireMarker(operation)
		},
		func(size int64, sum [sha256.Size]byte) (bool, error) {
			return w.DerivedTarget.Publisher().PublishSmallThumbnail(ctx, store.SmallThumbnailPublishInput{
				RecordingID: recordingID, Kind: variant.kind, RelPath: relPath, SizeBytes: size,
				DerivedGeneration: generation, SHA256: sum[:], SourceGeneration: args.SourceGeneration, PendingCopy: true,
			}, func() error { return nil })
		})
	if err != nil {
		return fmt.Errorf("publishing %s: %w", variant.kind, err)
	}
	if !published {
		log.Info("thumb_small: source changed or already committed, skipping", "kind", variant.kind)
		return nil
	}
	log.Info("thumb_small: committed", "kind", variant.kind, "rel_path", relPath, "size_bytes", size)
	return nil
}

// smallThumbnailRelPath は派生の置き場の相対パスを返す。世代 0 は接尾辞なし、再生成は世代を付けて上書きしない。
func smallThumbnailRelPath(recordingID int64, variant smallThumbnailVariant, generation int64) string {
	suffix := ""
	if generation > 0 {
		suffix = fmt.Sprintf(".g%d", generation)
	}
	return fmt.Sprintf("thumbnails/%d%s%s.jpg", recordingID, variant.fileSuffix, suffix)
}

func (w *SmallThumbnailWorker) nextUnusedRelPath(ctx context.Context, recordingID int64, variant smallThumbnailVariant, generation int64) (string, int64, error) {
	for {
		relPath := smallThumbnailRelPath(recordingID, variant, generation)
		_, err := w.DerivedTarget.Objects().Head(ctx, relPath)
		if errors.Is(err, objstore.ErrNotFound) {
			return relPath, generation, nil
		}
		if err != nil {
			objstore.RecordError("head", err)
			return "", 0, err
		}
		if generation == int64(^uint64(0)>>1) {
			return "", 0, fmt.Errorf("%s generation overflow", variant.kind)
		}
		generation++
	}
}

// fetchSource は縮小元の本体サムネイルを、そのコピーのある置き場（storeName）から scratch へ取り出す。
func (w *SmallThumbnailWorker) fetchSource(ctx context.Context, storeName, relPath, scratchDir string) (string, error) {
	objects := w.InputObjects[storeName]
	if objects == nil {
		return "", fmt.Errorf("thumbnail input store %q is not readable by this worker", storeName)
	}
	reader, ok := objects.(objstore.Reader)
	if !ok {
		return "", fmt.Errorf("input object store %q does not support streaming reads", storeName)
	}
	body, err := reader.Get(ctx, relPath)
	if err != nil {
		objstore.RecordError("get", err)
		return "", fmt.Errorf("getting source thumbnail %q: %w", relPath, err)
	}
	defer func() { _ = body.Close() }()
	inputPath := filepath.Join(scratchDir, "source.jpg")
	file, err := os.OpenFile(inputPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", fmt.Errorf("creating scratch source: %w", err)
	}
	n, copyErr := io.Copy(file, body)
	closeErr := file.Close()
	if copyErr != nil {
		objstore.RecordError("get", copyErr)
		return "", fmt.Errorf("downloading source thumbnail %q: %w", relPath, copyErr)
	}
	if closeErr != nil {
		return "", fmt.Errorf("closing scratch source: %w", closeErr)
	}
	if n == 0 {
		return "", fmt.Errorf("source thumbnail %q is empty", relPath)
	}
	return inputPath, nil
}

// resize は入力の JPEG を小さい版へ縮小する（ffmpeg は mediaexec 経由）。
func (w *SmallThumbnailWorker) resize(ctx context.Context, variant smallThumbnailVariant, inputPath, outputPath string) error {
	args := []string{
		"-y",
		"-i", inputPath,
		"-frames:v", "1",
		"-vf", variant.filter,
		"-q:v", smallThumbnailQuality,
		outputPath,
	}
	out, err := mediaexec.CommandOutput(ctx, ffargs.FFmpegPath(w.FFmpeg), args...)
	if err != nil {
		return fmt.Errorf("ffmpeg: %w: %s", err, bytes.TrimSpace(out))
	}
	return nil
}
