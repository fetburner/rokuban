package streamer

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/originalformat"
	"github.com/fetburner/rokuban/internal/store"
)

const recordingTSRoutePattern = "/api/media/stores/{store}/recordings/{id}/ts/{version}"

var (
	errRecordingTSStale       = errors.New("recording TS generation is stale")
	errRecordingTSUnavailable = errors.New("recording TS database is unavailable")
	// errRecordingTSMissing は開こうとした入力のファイルが無いことを表す。
	errRecordingTSMissing = errors.New("recording TS file is missing")
)

type recordingTSTargets interface {
	GetRecordingPlaybackInput(context.Context, int64) (store.RecordingPlaybackInput, error)
}

// RecordingTSMount は 1 つの置き場について RecordingTS が読むものを表す。
type RecordingTSMount struct {
	// Media はその置き場に束縛した録画の読み取り。
	Media recordingTSTargets
	// Root はその置き場の media dir。
	Root string
}

// RecordingTS は録画の入力を変換せずに Range 対応で返す。
//
// 置き場ごとの RecordingTSMount を持ち、URL の store で選ぶ。
// ブラウザの放送 TS 再生（originalformat.PlaybackBroadcastTS）のための経路で、
// 入力の形式がその再生方式でなければ配らない。
type RecordingTS struct {
	mounts map[string]RecordingTSMount
	// format は入力の形式である。形式は DB に保存しないので、ingest がコミットする形式を持つ。
	format originalformat.Format
}

// NewRecordingTS は置き場名から RecordingTSMount への対応で RecordingTS を作る。
func NewRecordingTS(mounts map[string]RecordingTSMount) *RecordingTS {
	return &RecordingTS{mounts: mounts, format: originalformat.Committed}
}

// Mount は GET と HEAD の世代付き TS ルートを登録する。
func (h *RecordingTS) Mount(r chi.Router) {
	r.Get(recordingTSRoutePattern, h.Serve)
	r.Head(recordingTSRoutePattern, h.Serve)
}

// Serve は録画の入力を返す。原本は http.ServeContent で、temp は開いた時点のサイズに
// 固定して返す。temp の末尾より先の Range には 416 を返す。
//
// temp は commit の後に unlink されて名前を失うので、開けなかったときだけ 1 回引き直す。
func (h *RecordingTS) Serve(w http.ResponseWriter, r *http.Request) {
	if h.format.Playback() != originalformat.PlaybackBroadcastTS {
		// 放送 TS として再生できない形式を TS の MIME で配らない。API もこの形式には
		// playbackUrl を返さない。
		http.NotFound(w, r)
		return
	}
	storeName := chi.URLParam(r, "store")
	mount, ok := h.mounts[storeName]
	if !ok {
		http.NotFound(w, r)
		return
	}
	recordingID, ok := parseCanonicalRecordingID(chi.URLParam(r, "id"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	version := chi.URLParam(r, "version")
	if !strings.HasPrefix(version, "v") {
		http.NotFound(w, r)
		return
	}
	generation, ok := parseCanonicalRecordingID(strings.TrimPrefix(version, "v"))
	if !ok {
		http.NotFound(w, r)
		return
	}

	ctx := r.Context()
	target, err := lookupRecordingTSTarget(ctx, mount.Media, storeName, recordingID, generation)
	var file *os.File
	var size int64
	if err == nil {
		file, size, err = openRecordingTS(ctx, mount, storeName, recordingID, generation, target)
	}
	if errors.Is(err, errRecordingTSMissing) && target.Kind == store.RecordingPlaybackInputTemp {
		// ingest は commit の後に temp を unlink する。開く前に temp の名前が消えたなら、
		// 引き直した入力（通常は原本）を 1 回だけ開き直す。
		target, err = lookupRecordingTSTarget(ctx, mount.Media, storeName, recordingID, generation)
		if err == nil {
			file, size, err = openRecordingTS(ctx, mount, storeName, recordingID, generation, target)
		}
	}
	switch {
	case errors.Is(err, store.ErrNotFound):
		http.NotFound(w, r)
		return
	case errors.Is(err, errRecordingTSMissing):
		slog.Warn("streamer: recording TS target file is missing", "recording_id", recordingID, "rel_path", target.RelPath)
		http.NotFound(w, r)
		return
	case errors.Is(err, errRecordingTSStale):
		writeRecordingTSStale(w)
		return
	case errors.Is(err, errRecordingTSUnavailable):
		slog.Warn("streamer: checking recording TS target failed", "recording_id", recordingID, "generation", generation, "err", err)
		writeRecordingTSUnavailable(w)
		return
	case err != nil:
		slog.Error("streamer: opening recording TS", "recording_id", recordingID, "generation", generation, "err", err)
		http.Error(w, "recording TS is unavailable", http.StatusInternalServerError)
		return
	}
	defer func() {
		if err := file.Close(); err != nil {
			slog.Warn("streamer: closing recording TS", "recording_id", recordingID, "generation", generation, "err", err)
		}
	}()
	w.Header().Set("Content-Type", originalformat.ContentTypeTS)
	// 本体を返す応答は nginx に先読みさせない。X-Accel-Redirect に委ねないため proxy を通る。
	w.Header().Set("X-Accel-Buffering", "no")
	if target.Kind == store.RecordingPlaybackInputTemp {
		w.Header().Set("Cache-Control", "no-store")
		serveRecordingTempTS(w, r, file, size)
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
	if size != target.SizeBytes {
		slog.Warn("streamer: file size differs from the committed size",
			"recording_id", recordingID, "rel_path", target.RelPath,
			"committed", target.SizeBytes, "actual", size)
	}
	http.ServeContent(w, r, "", time.Time{}, file)
}

// serveRecordingTempTS は temp の開いた時点のサイズまでを返す。
// SectionReader が開いた後に伸びた分を隠し、末尾より先の Range には 416 を返す。
func serveRecordingTempTS(w http.ResponseWriter, r *http.Request, file *os.File, size int64) {
	// SectionReader keeps a growing ingest temp at the size observed immediately after open.
	serveContent := recordingTSResponseWriter{ResponseWriter: w, cacheControl: w.Header().Get("Cache-Control")}
	if size == 0 && recordingTSValidByteRange(r.Header.Get("Range")) {
		// ServeContent deliberately ignores Range for a zero-length file. For an empty ingest temp,
		// a syntactically valid byte range still means the reader is already at the growing EOF.
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Content-Range", "bytes */0")
		if r.Method == http.MethodHead {
			serveContent.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		} else {
			http.Error(serveContent, "range not satisfiable", http.StatusRequestedRangeNotSatisfiable)
		}
		return
	}
	http.ServeContent(serveContent, r, "", time.Time{}, io.NewSectionReader(file, 0, size))
}

// recordingTSValidByteRange reports whether the header contains a syntactically valid byte range.
// It mirrors the syntax check needed for empty temps, where ServeContent treats valid unsatisfiable
// ranges as a successful empty response.
func recordingTSValidByteRange(value string) bool {
	if !strings.HasPrefix(value, "bytes=") {
		return false
	}
	haveRange := false
	for _, part := range strings.Split(value[len("bytes="):], ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		start, end, found := strings.Cut(part, "-")
		if !found {
			return false
		}
		start, end = strings.TrimSpace(start), strings.TrimSpace(end)
		if start == "" {
			if end == "" || strings.HasPrefix(end, "-") {
				return false
			}
			if suffix, err := strconv.ParseInt(end, 10, 64); err != nil || suffix < 0 {
				return false
			}
			haveRange = true
			continue
		}
		first, err := strconv.ParseInt(start, 10, 64)
		if err != nil || first < 0 {
			return false
		}
		if end != "" {
			last, err := strconv.ParseInt(end, 10, 64)
			if err != nil || first > last {
				return false
			}
		}
		haveRange = true
	}
	return haveRange
}

// recordingTSResponseWriter restores the cache policy on ServeContent's 416 error response.
// ServeContent clears Cache-Control before it writes errors because the header may only apply to
// a successful representation. A 416 for a growing temp is itself a retry signal, so it must not
// be cached.
type recordingTSResponseWriter struct {
	http.ResponseWriter
	cacheControl string
}

func (w recordingTSResponseWriter) WriteHeader(statusCode int) {
	if statusCode == http.StatusRequestedRangeNotSatisfiable && w.cacheControl != "" {
		w.Header().Set("Cache-Control", w.cacheControl)
	}
	w.ResponseWriter.WriteHeader(statusCode)
}

func (w recordingTSResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func writeRecordingTSUnavailable(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "1")
	http.Error(w, "recording TS is not ready", http.StatusServiceUnavailable)
}

func writeRecordingTSStale(w http.ResponseWriter) {
	http.Error(w, "recording TS generation is stale", http.StatusGone)
}

func recordingTSStoreMatches(target store.RecordingPlaybackInput, storeName string) bool {
	switch target.Kind {
	case store.RecordingPlaybackInputOriginal:
		return true
	case store.RecordingPlaybackInputTemp:
		return target.StoreName == storeName
	default:
		return false
	}
}

// lookupRecordingTSTarget は録画の入力を DB から引き、URL の置き場と世代に合うかを確かめる。
// 返すエラーは store.ErrNotFound（404）、errRecordingTSStale（410）、errRecordingTSUnavailable（503）のいずれか。
func lookupRecordingTSTarget(ctx context.Context, media recordingTSTargets, storeName string, recordingID, generation int64) (store.RecordingPlaybackInput, error) {
	target, err := media.GetRecordingPlaybackInput(ctx, recordingID)
	if errors.Is(err, store.ErrNotFound) {
		return target, store.ErrNotFound
	}
	if err != nil {
		return target, fmt.Errorf("%w: %w", errRecordingTSUnavailable, err)
	}
	if !recordingTSStoreMatches(target, storeName) {
		return target, store.ErrNotFound
	}
	if target.IngestGeneration != generation {
		return target, errRecordingTSStale
	}
	return target, nil
}

// openRecordingTS は target の通常ファイルを開き、開いた後に DB を引き直して同じ入力であることを確かめる。
// 開くまでの間に別の入力へ入れ替わったものを配らないためである。
// 無い（errRecordingTSMissing）・通常ファイルでない・引き直しで別物になった場合は store.ErrNotFound。
// 他は lookupRecordingTSTarget のエラーをそのまま返す。
func openRecordingTS(ctx context.Context, mount RecordingTSMount, storeName string, recordingID, generation int64, target store.RecordingPlaybackInput) (*os.File, int64, error) {
	path, err := mediapath.Resolve(mount.Root, target.RelPath)
	if err != nil {
		return nil, 0, store.ErrNotFound
	}
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, errRecordingTSMissing
		}
		return nil, 0, fmt.Errorf("opening recording TS: %w", err)
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, 0, fmt.Errorf("stating recording TS: %w", err)
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, 0, store.ErrNotFound
	}
	openedSize := info.Size()

	current, err := lookupRecordingTSTarget(ctx, mount.Media, storeName, recordingID, generation)
	if err != nil {
		_ = file.Close()
		return nil, 0, err
	}
	if !sameRecordingTSInput(mount.Root, info, target, current) {
		_ = file.Close()
		return nil, 0, store.ErrNotFound
	}
	return file, openedSize, nil
}

// sameRecordingTSInput は、開いたファイル opened が引き直した入力 current と同じものかを判定する。
// 例外は temp で開いたファイルが原本の canonical パスと同じ inode の場合である。ingest は temp を
// canonical パスへ hard link してから原本の行を commit するので、commit をまたいで開いた fd は原本と同じファイルを指す。
// 引き直しの世代は URL の世代と照合済みなので、ここでは比べない。
func sameRecordingTSInput(root string, opened os.FileInfo, target, current store.RecordingPlaybackInput) bool {
	if target.Kind == store.RecordingPlaybackInputTemp && current.Kind == store.RecordingPlaybackInputOriginal {
		path, err := mediapath.Resolve(root, current.RelPath)
		if err != nil {
			return false
		}
		info, err := os.Stat(path)
		if err != nil {
			return false
		}
		return os.SameFile(opened, info)
	}
	if current.Kind != target.Kind || current.RelPath != target.RelPath {
		return false
	}
	if target.Kind == store.RecordingPlaybackInputOriginal && current.ID != target.ID {
		return false
	}
	if target.Kind == store.RecordingPlaybackInputTemp && current.StoreName != target.StoreName {
		return false
	}
	return true
}

// parseCanonicalRecordingID accepts only the decimal spelling used by
// recordings.id in URLs. Aliases such as 00123 are rejected so one recording
// cannot have multiple URL identities.
func parseCanonicalRecordingID(raw string) (int64, bool) {
	if raw == "" || (len(raw) > 1 && raw[0] == '0') {
		return 0, false
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < 0 || strconv.FormatInt(v, 10) != raw {
		return 0, false
	}
	return v, true
}
