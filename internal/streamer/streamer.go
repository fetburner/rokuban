// Package streamer は録画ファイルのバイト配信を担う。
//
// api ロールはファイルシステムに依存しない（不変条件 1）ため、バイト転送は
// この streamer の所有物として分けている。monolith では同一プロセスなので
// ルーターから直接マウントするが、境界を最初から引いておくことで
// 分散構成でロールを分けるときにコードを動かさずに済む。
package streamer

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
)

// contentTypeOriginal は録画原本の Content-Type。mirakc の record stream と揃える。
const contentTypeOriginal = "video/MP2T"

// contentTypeMP4 は encoded 派生物（MP4 progressive）の Content-Type。
const contentTypeMP4 = "video/mp4"

// thumbnailContentType はサムネイル JPEG の Content-Type。
const thumbnailContentType = "image/jpeg"

// Config は Streamer の設定。
type Config struct {
	// MediaRoots はこのプロセスがマウントした FS 置き場の名前から root への対応。
	// 原本は `/api/media/stores/{store}/recordings/{id}/...` で、マウントした置き場のものだけを配る。
	MediaRoots map[string]string

	// AccelLocation が空でなければ X-Accel-Redirect でバイト転送を
	// リバースプロキシに委ねる（issue #1 の nginx コメント）。
	//
	// 認可判定はアプリ、バイト転送は nginx という分担で、アプリ側のコストは
	// ヘッダー 1 個。値は nginx の internal location（例: /_media/）で、
	// store があれば /stores/<名前>/ を挟んで相対パスを連結した URI を返す。
	AccelLocation string

	// ObjectStores は派生物の置き場。API ロールからは渡さず、streamer ロールだけが接続する。
	ObjectStores map[string]objstore.Store

	// SignedURLExpiry は S3 へ 302 するときの URL の寿命。0 なら 24 時間。
	SignedURLExpiry time.Duration

	// FFmpeg / FFprobe はコマの切り出し（/frame）で使う。空なら PATH の
	// ffmpeg / ffprobe。**ライブ視聴の LiveConfig とは別に持つ** --- ライブを
	// 切った構成（録画配信とコマの切り出しだけ）でもコマは要る。
	FFmpeg  string
	FFprobe string
}

// Streamer は録画ファイルを配信する。
type Streamer struct {
	media store.MediaServing
	cfg   Config

	// runCmd はテストで差し替える実行フック。nil なら exec.CommandContext。
	runCmd func(ctx context.Context, name string, args ...string) ([]byte, error)
}

// New は Streamer を生成する。
func New(media store.MediaServing, cfg Config) *Streamer {
	return &Streamer{media: media, cfg: cfg}
}

// Mount はルーターに配信エンドポイントを登録する。
func (s *Streamer) Mount(r chi.Router) {
	// 原本は置き場の URL で配る。encoded（?profile=）は派生物で、置き場の無い URL で配る。
	const originalPath = "/api/media/stores/{store}/recordings/{id}/file"
	r.Get(originalPath, s.RecordingFile)
	// HEAD も登録する。VLC やブラウザはシーク前に HEAD で Content-Length と
	// Accept-Ranges を取るため、405 を返すとシーク再生に失敗しうる。
	// http.ServeContent は HEAD ならヘッダーだけを書くので実装は共通でよい。
	r.Head(originalPath, s.RecordingFile)
	const path = "/api/media/recordings/{id}/file"
	r.Get(path, s.RecordingFile)
	r.Head(path, s.RecordingFile)

	// サムネイルは openapi に載せない（原本 /file と同じ理由。バイナリ配信で
	// 生成クライアントが壊れる。issue #66 / docs/api.md）。
	const thumbPath = "/api/media/recordings/{id}/thumbnail"
	r.Get(thumbPath, s.RecordingThumbnail)
	r.Head(thumbPath, s.RecordingThumbnail)

	// シークプレビュー用のタイル画像。poster と同じく openapi には載せない。
	const seekTilesPath = "/api/media/recordings/{id}/seek-tiles"
	r.Get(seekTilesPath, s.RecordingSeekTiles)
	r.Head(seekTilesPath, s.RecordingSeekTiles)

	// CM の枠を教えるための 1 コマ（原本からのみ。issue #886）。バイナリ配信なので
	// openapi には載せない。HEAD は登録しない --- コマを作るために ffmpeg を
	// 回すことになり、存在確認の手段としては高すぎる。
	r.Get("/api/media/stores/{store}/recordings/{id}/frame", s.RecordingFrame)
}

// serveAsset は DB から解決した 1 アセットをディスクから（または X-Accel で）配信する。
type serveAsset struct {
	relPath   string
	store     string
	sizeBytes int64
	// derived は原本以外のアセットを置き場のインターフェース経由で配信する。
	derived bool
	// sidecar は WebVTT 字幕サイドカーかどうか。サイドカーは encoded 行の
	// 隣接ファイルであり、独立した media_assets 行（size_bytes・存在の保証）を
	// 持たない --- 字幕を使っていない全 encoded 再生で発生する既定状態なので、
	// 欠損やサイズ不一致を「コミットがあるのにファイルが無い」不整合の WARN
	// として記録しない（通常アセットは既定 false のまま配線不要）。
	sidecar bool
	// contentType は明示する（ServeContent の拡張子推測に頼らない）。
	contentType string
	// contentDisposition は応答の Content-Disposition。原本と encoded だけが持つ（保存名）。
	// サムネイル・シークタイル・字幕サイドカーは空のまま（付けない）。署名 URL の Presign にも同じ値を渡す。
	contentDisposition string
}

// RecordingFile は GET/HEAD /api/media/recordings/{id}/file を処理する。
//
// profile クエリが無ければ原本（kind=original）、あれば encoded 派生物。
// Range・If-Range・If-Modified-Since の扱いは http.ServeContent に任せる。
// *os.File を渡しているので sendfile が効き、家庭内 LAN を飽和させる用途では
// nginx を挟む必要がない（docs/api.md）。
func (s *Streamer) RecordingFile(w http.ResponseWriter, r *http.Request) {
	id, err := parseRecordingID(r)
	if err != nil {
		http.Error(w, "invalid recording id", http.StatusBadRequest)
		return
	}

	profile := strings.TrimSpace(r.URL.Query().Get("profile"))
	track := strings.TrimSpace(r.URL.Query().Get("track"))
	if track != "" && (track != "subtitles" || profile == "") {
		http.Error(w, "invalid track", http.StatusBadRequest)
		return
	}
	asset, err := s.lookupAsset(r, id, profile)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			http.NotFound(w, r)
			return
		}
		slog.Error("streamer: looking up media asset", "recording_id", id, "profile", profile, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if track == "subtitles" {
		subPath, subErr := mediapath.SubtitleSibling(asset.relPath)
		if subErr != nil {
			// encoded の rel_path が拡張子を持たない等、サイドカーパスを
			// 構成できない。字幕サイドカーは無いのと同じ扱いで 404。
			http.NotFound(w, r)
			return
		}
		asset.relPath = subPath
		asset.contentType = "text/vtt; charset=utf-8"
		asset.sidecar = true
		asset.derived = true
		asset.contentDisposition = ""
	}

	s.serveAsset(w, r, id, asset)
}

// RecordingThumbnail は GET /api/media/recordings/{id}/thumbnail を処理する。
//
// kind = 'thumbnail' の active アセットを JPEG で返す。未生成・ごみ箱は 404。
// ?size=small は一覧・カード用の小さいサムネイル（kind = 'thumb_sm'）を返す。
// 小さい版の行が無い録画は本体を返す（既存録画の表示を壊さない）。行はあるのに
// 読めるコピーが無いときは 404 にし、本体へは落とさない。size の未知の値は 400。
// openapi には載せない（原本 /file と同じ。docs/api.md）。
func (s *Streamer) RecordingThumbnail(w http.ResponseWriter, r *http.Request) {
	id, err := parseRecordingID(r)
	if err != nil {
		http.Error(w, "invalid recording id", http.StatusBadRequest)
		return
	}
	switch size := r.URL.Query().Get("size"); size {
	case "":
		s.serveThumbnailBody(w, r, id)
	case "small":
		s.serveSmallThumbnail(w, r, id)
	default:
		http.Error(w, "invalid size", http.StatusBadRequest)
	}
}

// serveSmallThumbnail は小さいサムネイルを返す。行の有無は DB で決め、ファイルの有無では決めない。
func (s *Streamer) serveSmallThumbnail(w http.ResponseWriter, r *http.Request, id int64) {
	row, err := s.media.GetSmallThumbnailMediaAssetForServing(r.Context(), id)
	if err == nil {
		s.serveAsset(w, r, id, serveAsset{
			relPath:     row.RelPath,
			store:       row.Store,
			sizeBytes:   row.SizeBytes,
			derived:     true,
			contentType: thumbnailContentType,
		})
		return
	}
	if !errors.Is(err, store.ErrNotFound) {
		slog.Error("streamer: looking up small thumbnail asset", "recording_id", id, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	hasRow, err := s.media.HasSmallThumbnailMediaAsset(r.Context(), id)
	if err != nil {
		slog.Error("streamer: checking small thumbnail row", "recording_id", id, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if !hasRow {
		// 小さい版をまだ作っていない録画は本体を返す。
		s.serveThumbnailBody(w, r, id)
		return
	}
	// 行はあるが読めるコピーが無い。ごみ箱・削除済みなら本体も無いので黙って 404 にする。
	if _, err := s.media.GetThumbnailMediaAssetForServing(r.Context(), id); err == nil {
		slog.Warn("streamer: small thumbnail row has no readable copy", "recording_id", id)
	}
	http.NotFound(w, r)
}

// serveThumbnailBody は本体のサムネイル（kind = 'thumbnail'）を返す。
func (s *Streamer) serveThumbnailBody(w http.ResponseWriter, r *http.Request, id int64) {
	row, err := s.media.GetThumbnailMediaAssetForServing(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			http.NotFound(w, r)
			return
		}
		slog.Error("streamer: looking up thumbnail asset", "recording_id", id, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	s.serveAsset(w, r, id, serveAsset{
		relPath:     row.RelPath,
		store:       row.Store,
		sizeBytes:   row.SizeBytes,
		derived:     true,
		contentType: thumbnailContentType,
	})
}

// RecordingSeekTiles は GET /api/media/recordings/{id}/seek-tiles を処理する。
//
// kind = 'seek_tiles' の active アセットを 1 枚の JPEG（10 列の格子）で返す。
// **未生成・ごみ箱・存在しない録画はすべて 404**（poster と同じ契約）。
// クライアントは 404 なら今までどおり poster だけの見た目に戻る。
func (s *Streamer) RecordingSeekTiles(w http.ResponseWriter, r *http.Request) {
	id, err := parseRecordingID(r)
	if err != nil {
		http.Error(w, "invalid recording id", http.StatusBadRequest)
		return
	}

	row, err := s.media.GetSeekTilesMediaAssetForServing(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			http.NotFound(w, r)
			return
		}
		slog.Error("streamer: looking up seek tiles asset", "recording_id", id, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	s.serveAsset(w, r, id, serveAsset{
		relPath:     row.RelPath,
		store:       row.Store,
		sizeBytes:   row.SizeBytes,
		derived:     true,
		contentType: thumbnailContentType,
	})
}

func parseRecordingID(r *http.Request) (int64, error) {
	return strconv.ParseInt(chi.URLParam(r, "id"), 10, 64)
}

// serveAsset は解決済みアセットをディスクから（または X-Accel で）配信する。
// original / encoded / thumbnail で共通（Range と X-Accel-Redirect も同じ経路）。
//
// rel_path は ingest/encode/thumbnail 時に検証済みだが、配信側でも独立に検証する。
// DB に不正な行が入った場合に任意ファイルを読み出させないため。
func (s *Streamer) serveAsset(w http.ResponseWriter, r *http.Request, recordingID int64, asset serveAsset) {
	if asset.derived {
		objects, ok := s.cfg.ObjectStores[asset.store]
		if !ok {
			slog.Error("streamer: derived object store is not configured", "recording_id", recordingID, "store", asset.store)
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		if local, ok := objects.(objstore.Local); ok {
			s.serveLocalObjectAsset(w, r, recordingID, asset, local)
			return
		}
		if _, ok := objects.(objstore.SignedURL); ok {
			s.serveSignedAsset(w, r, recordingID, asset, objects)
			return
		}
		if rangeReader, ok := objects.(objstore.RangeReader); ok {
			s.serveRangeAsset(w, r, recordingID, asset, objects, rangeReader)
			return
		}
		slog.Error("streamer: derived object store cannot serve objects", "recording_id", recordingID, "store", asset.store)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	root, mounted := s.cfg.MediaRoots[asset.store]
	if !mounted {
		slog.Warn("streamer: the original's store is not mounted on this process",
			"recording_id", recordingID, "store", asset.store)
		http.NotFound(w, r)
		return
	}
	path, err := mediapath.Resolve(root, asset.relPath)
	if err != nil {
		slog.Error("streamer: rejecting rel_path outside the media directory",
			"recording_id", recordingID, "rel_path", asset.relPath, "err", err)
		http.NotFound(w, r)
		return
	}

	// X-Accel-Redirect が有効なら、認可判定だけ済ませてバイト転送は
	// リバースプロキシに委ねる。Range の扱いも nginx 側になる。
	// パス検証を通した後に返すのが要点（検証前に返すと任意ファイルを配らせられる）。
	if s.cfg.AccelLocation != "" {
		w.Header().Set("Content-Type", asset.contentType)
		setContentDisposition(w, asset)
		w.Header().Set("X-Accel-Redirect", accelURI(s.cfg.AccelLocation, asset.store, asset.relPath))
		return
	}

	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if asset.sidecar {
				// WebVTT サイドカーは独立した media_assets 行を持たず、字幕の無い
				// 番組では最初から作られない（docs/api/media.md）。存在しなくても
				// 「コミットがあるのにファイルが無い」不整合ではないので WARN しない。
				http.NotFound(w, r)
				return
			}
			// コミット（DB 行）があるのにファイルが無いのは不整合。孤児回収や
			// 外部からの削除で起こりうるので、記録して 404 にする。
			slog.Warn("streamer: media asset row exists but the file is missing",
				"recording_id", recordingID, "rel_path", asset.relPath)
			http.NotFound(w, r)
			return
		}
		slog.Error("streamer: opening media file", "recording_id", recordingID, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil {
		slog.Error("streamer: stat media file", "recording_id", recordingID, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if info.IsDir() {
		slog.Error("streamer: rel_path points at a directory",
			"recording_id", recordingID, "rel_path", asset.relPath)
		http.NotFound(w, r)
		return
	}

	// size_bytes は commit 時に照合した値。実ファイルと違うならコミット後に
	// 改変・切り詰めが起きている。配信は続けるが（ユーザーは録画を見たい）
	// 不整合として記録する。サイドカーは size_bytes を持たない（常に 0）ので
	// 対象外。
	if !asset.sidecar && info.Size() != asset.sizeBytes {
		slog.Warn("streamer: file size differs from the committed size",
			"recording_id", recordingID, "rel_path", asset.relPath,
			"committed", asset.sizeBytes, "actual", info.Size())
	}

	// ServeContent は name から Content-Type を推測しようとするので明示する。
	w.Header().Set("Content-Type", asset.contentType)
	setContentDisposition(w, asset)
	// 録画は一度書いたら変わらないが、ごみ箱からの復元などで同じ URL の
	// 中身が入れ替わりうるので immutable は付けない。
	w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")

	// name は Content-Type 推測にしか使われない。上で明示済みなので空でよい。
	http.ServeContent(w, r, "", info.ModTime(), f)
}

func (s *Streamer) serveLocalObjectAsset(w http.ResponseWriter, r *http.Request, recordingID int64, asset serveAsset, local objstore.Local) {
	f, object, err := local.Open(r.Context(), asset.relPath)
	if err != nil {
		if errors.Is(err, objstore.ErrNotFound) {
			if !asset.sidecar {
				slog.Warn("streamer: media asset row exists but the derived object is missing",
					"recording_id", recordingID, "store", asset.store, "rel_path", asset.relPath)
			}
			http.NotFound(w, r)
			return
		}
		objstore.RecordError("open", err)
		slog.Error("streamer: opening derived object", "recording_id", recordingID, "store", asset.store,
			"rel_path", asset.relPath, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	defer func() { _ = f.Close() }()
	if !asset.sidecar && object.Size != asset.sizeBytes {
		slog.Warn("streamer: derived object size differs from the committed size",
			"recording_id", recordingID, "store", asset.store, "rel_path", asset.relPath,
			"committed", asset.sizeBytes, "actual", object.Size)
	}
	if s.cfg.AccelLocation != "" {
		// Local が設定済みでも Store API で key の存在とサイズを確認してから、
		// original と同じく nginx へ転送する。FS の Range は nginx が処理する。
		w.Header().Set("Content-Type", asset.contentType)
		setContentDisposition(w, asset)
		w.Header().Set("X-Accel-Redirect", accelURI(s.cfg.AccelLocation, asset.store, asset.relPath))
		return
	}
	w.Header().Set("Content-Type", asset.contentType)
	setContentDisposition(w, asset)
	w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
	http.ServeContent(w, r, "", object.LastModified, f)
}

func (s *Streamer) serveSignedAsset(w http.ResponseWriter, r *http.Request, recordingID int64, asset serveAsset, objects objstore.Store) {
	_, ok := s.headDerivedObject(w, r, recordingID, asset, objects)
	if !ok {
		return
	}
	signer, ok := objects.(objstore.SignedURL)
	if !ok {
		slog.Error("streamer: object store cannot issue signed URLs", "store", asset.store)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	expires := s.cfg.SignedURLExpiry
	if expires <= 0 {
		expires = objstore.DefaultURLExpiry
	}
	target, err := signer.Presign(r.Context(), asset.relPath, r.Method, expires, asset.contentType, asset.contentDisposition)
	if err != nil {
		objstore.RecordError("presign", err)
		slog.Error("streamer: creating signed object URL", "recording_id", recordingID, "store", asset.store,
			"rel_path", asset.relPath, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", asset.contentType)
	w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
	http.Redirect(w, r, target, http.StatusFound)
}

func (s *Streamer) serveRangeAsset(w http.ResponseWriter, r *http.Request, recordingID int64, asset serveAsset, objects objstore.Store, rangeReader objstore.RangeReader) {
	object, ok := s.headDerivedObject(w, r, recordingID, asset, objects)
	if !ok {
		return
	}
	w.Header().Set("Content-Type", asset.contentType)
	w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
	w.Header().Set("X-Accel-Buffering", "no")
	setContentDisposition(w, asset)
	reader := &rangeReadSeeker{
		ctx: r.Context(), rangeReader: rangeReader, key: asset.relPath,
		size: object.Size, recordingID: recordingID, store: asset.store,
	}
	defer func() { _ = reader.Close() }()
	http.ServeContent(w, r, "", object.LastModified, reader)
}

func (s *Streamer) headDerivedObject(w http.ResponseWriter, r *http.Request, recordingID int64, asset serveAsset, objects objstore.Store) (objstore.Object, bool) {
	object, err := objects.Head(r.Context(), asset.relPath)
	if err != nil {
		if errors.Is(err, objstore.ErrNotFound) {
			if !asset.sidecar {
				slog.Warn("streamer: media asset row exists but the derived object is missing",
					"recording_id", recordingID, "store", asset.store, "rel_path", asset.relPath)
			}
			http.NotFound(w, r)
			return objstore.Object{}, false
		}
		objstore.RecordError("head", err)
		slog.Error("streamer: checking derived object", "recording_id", recordingID, "store", asset.store,
			"rel_path", asset.relPath, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return objstore.Object{}, false
	}
	logDerivedSizeMismatch(recordingID, asset, object)
	return object, true
}

func logDerivedSizeMismatch(recordingID int64, asset serveAsset, object objstore.Object) {
	if !asset.sidecar && object.Size != asset.sizeBytes {
		slog.Warn("streamer: derived object size differs from the committed size",
			"recording_id", recordingID, "store", asset.store, "rel_path", asset.relPath,
			"committed", asset.sizeBytes, "actual", object.Size)
	}
}

// rangeReadSeeker は最初の Read まで置き場を開かずに範囲読みを ServeContent へ渡す。
type rangeReadSeeker struct {
	ctx         context.Context
	rangeReader objstore.RangeReader
	key         string
	size        int64
	recordingID int64
	store       string
	offset      int64
	body        io.ReadCloser
	failed      bool
}

func (r *rangeReadSeeker) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if r.offset >= r.size {
		return 0, io.EOF
	}
	if r.body == nil {
		body, err := r.rangeReader.GetFrom(r.ctx, r.key, r.offset)
		if err != nil {
			r.recordReadError(err)
			return 0, err
		}
		r.body = body
	}
	if remaining := r.size - r.offset; int64(len(p)) > remaining {
		p = p[:remaining]
	}
	n, err := r.body.Read(p)
	r.offset += int64(n)
	if r.offset >= r.size {
		_ = r.body.Close()
		r.body = nil
	}
	if err == io.EOF && r.offset < r.size {
		err = io.ErrUnexpectedEOF
	}
	if err != nil && err != io.EOF && !r.failed {
		r.recordReadError(err)
	}
	return n, err
}

func (r *rangeReadSeeker) recordReadError(err error) {
	if r.failed {
		return
	}
	r.failed = true
	if r.ctx.Err() != nil {
		return
	}
	objstore.RecordError("get", err)
	slog.Error("streamer: reading derived object", "recording_id", r.recordingID, "store", r.store,
		"rel_path", r.key, "err", err)
}

func (r *rangeReadSeeker) Seek(offset int64, whence int) (int64, error) {
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = r.offset + offset
	case io.SeekEnd:
		next = r.size + offset
	default:
		return r.offset, errors.New("invalid seek whence")
	}
	if next < 0 {
		return r.offset, errors.New("negative seek offset")
	}
	if r.body != nil {
		_ = r.body.Close()
		r.body = nil
	}
	r.offset = next
	return next, nil
}

func (r *rangeReadSeeker) Close() error {
	if r.body == nil {
		return nil
	}
	err := r.body.Close()
	r.body = nil
	return err
}

// lookupAsset は profile の有無で original / encoded を解決する。
func (s *Streamer) lookupAsset(r *http.Request, recordingID int64, profile string) (serveAsset, error) {
	if profile == "" {
		storeName := chi.URLParam(r, "store")
		if _, mounted := s.cfg.MediaRoots[storeName]; !mounted {
			// 置き場を持たない URL か、この Pod がマウントしていない置き場。配らない。
			return serveAsset{}, store.ErrNotFound
		}
		row, err := s.media.GetOriginalMediaAssetForServingInStore(r.Context(), recordingID, storeName)
		if err != nil {
			return serveAsset{}, err
		}
		return serveAsset{
			relPath:            row.RelPath,
			store:              row.Store,
			sizeBytes:          row.SizeBytes,
			contentType:        contentTypeOriginal,
			contentDisposition: attachmentDisposition(row.RelPath),
		}, nil
	}

	row, err := s.media.GetEncodedMediaAssetForServing(r.Context(), recordingID, profile)
	if err != nil {
		return serveAsset{}, err
	}
	return serveAsset{
		relPath:            row.RelPath,
		store:              row.Store,
		sizeBytes:          row.SizeBytes,
		derived:            true,
		contentType:        contentTypeForPath(row.RelPath),
		contentDisposition: attachmentDisposition(row.RelPath),
	}, nil
}

// attachmentDisposition は保存名の Content-Disposition の値を組み立てる。
//
// rel_path の区切りは DB 上で "/" と決まっているので path.Base を使う。
// attachment にするのは、別オリジンへの 302 では download 属性が効かず、inline だと保存されないため
// （docs/api/media/recording.md「保存名」）。
func attachmentDisposition(relPath string) string {
	return mime.FormatMediaType("attachment", map[string]string{"filename": path.Base(relPath)})
}

// setContentDisposition は asset.contentDisposition が空でなければ応答に載せる。
func setContentDisposition(w http.ResponseWriter, asset serveAsset) {
	if asset.contentDisposition == "" {
		return
	}
	w.Header().Set("Content-Disposition", asset.contentDisposition)
}

// contentTypeForPath は派生物の拡張子から Content-Type を決める。
// 不明なら application/octet-stream（ブラウザは <video> で拒否する）。
func contentTypeForPath(relPath string) string {
	switch strings.ToLower(filepath.Ext(relPath)) {
	case ".mp4", ".m4v":
		return contentTypeMP4
	case ".webm":
		return "video/webm"
	case ".mkv":
		return "video/x-matroska"
	case ".ts", ".m2ts":
		return contentTypeOriginal
	default:
		return "application/octet-stream"
	}
}

// accelURI は X-Accel-Redirect に載せる internal location の URI を組み立てる。
//
// nginx は X-Accel-Redirect の値を URI として解釈するため、パス要素は
// URL エスケープする。番組名由来のファイル名には空白・括弧・日本語が入る。
func accelURI(location, store, relPath string) string {
	segments := strings.Split(filepath.ToSlash(relPath), "/")
	for i, seg := range segments {
		segments[i] = url.PathEscape(seg)
	}
	base := strings.TrimSuffix(location, "/")
	if store != "" {
		base += "/stores/" + url.PathEscape(store)
	}
	return base + "/" + strings.Join(segments, "/")
}
