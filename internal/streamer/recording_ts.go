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
	"github.com/fetburner/rokuban/internal/store"
)

const recordingTSRoutePattern = "/api/media/stores/{store}/recordings/{id}/ts/{version}"

var (
	errRecordingTSStale       = errors.New("recording TS generation is stale")
	errRecordingTSUnavailable = errors.New("recording TS database is unavailable")
)

type recordingTSTargets interface {
	GetRecordingHLSTarget(context.Context, int64) (store.RecordingHLSInputTarget, error)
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
type RecordingTS struct {
	mounts map[string]RecordingTSMount
}

// NewRecordingTS は置き場名から RecordingTSMount への対応で RecordingTS を作る。
func NewRecordingTS(mounts map[string]RecordingTSMount) *RecordingTS {
	return &RecordingTS{mounts: mounts}
}

// Mount は GET と HEAD の世代付き TS ルートを登録する。
func (h *RecordingTS) Mount(r chi.Router) {
	r.Get(recordingTSRoutePattern, h.Serve)
	r.Head(recordingTSRoutePattern, h.Serve)
}

// Serve は録画の入力を http.ServeContent で返す。
//
// temp はファイルを開いた時点のサイズまでを返すので、末尾より先の Range には
// 416 を返す。呼び出し側（ブラウザ）はそれを「まだ続きが無い」として待つ。
func (h *RecordingTS) Serve(w http.ResponseWriter, r *http.Request) {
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

	target, err := mount.Media.GetRecordingHLSTarget(r.Context(), recordingID)
	if errors.Is(err, store.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		slog.Warn("streamer: checking recording TS target failed", "recording_id", recordingID, "generation", generation, "err", err)
		writeRecordingTSUnavailable(w)
		return
	}
	if !recordingTSStoreMatches(target, storeName) {
		http.NotFound(w, r)
		return
	}
	if target.IngestGeneration != generation {
		writeRecordingTSStale(w)
		return
	}

	file, size, err := openRecordingTS(r.Context(), mount, storeName, recordingID, target)
	switch {
	case errors.Is(err, store.ErrNotFound):
		http.NotFound(w, r)
		return
	case errors.Is(err, errRecordingTSStale):
		writeRecordingTSStale(w)
		return
	case errors.Is(err, errRecordingTSUnavailable):
		slog.Warn("streamer: verifying recording TS failed", "recording_id", recordingID, "generation", generation, "err", err)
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
	w.Header().Set("Content-Type", contentTypeOriginal)
	if target.Kind == store.RecordingHLSInputTemp {
		w.Header().Set("Cache-Control", "no-store")
	} else {
		w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
	}
	// SectionReader keeps a growing ingest temp at the size observed immediately after open.
	serveContent := recordingTSResponseWriter{ResponseWriter: w, cacheControl: w.Header().Get("Cache-Control")}
	if target.Kind == store.RecordingHLSInputTemp && size == 0 && recordingTSValidByteRange(r.Header.Get("Range")) {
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

func recordingTSStoreMatches(target store.RecordingHLSInputTarget, storeName string) bool {
	switch target.Kind {
	case store.RecordingHLSInputOriginal:
		return true
	case store.RecordingHLSInputTemp:
		return target.StoreName == storeName
	default:
		return false
	}
}

// openRecordingTS は target の通常ファイルを開き、開いた後に DB を引き直して同じ入力であることを確かめる。
// 開くまでの間に別の入力へ入れ替わったものを配らないためである。
// 無い・通常ファイルでない・引き直しで別物になった場合は store.ErrNotFound、世代が変わった場合は errRecordingTSStale。
func openRecordingTS(ctx context.Context, mount RecordingTSMount, storeName string, recordingID int64, target store.RecordingHLSInputTarget) (*os.File, int64, error) {
	path, err := mediapath.Resolve(mount.Root, target.RelPath)
	if err != nil {
		return nil, 0, store.ErrNotFound
	}
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			slog.Warn("streamer: recording TS target file is missing", "recording_id", recordingID, "rel_path", target.RelPath)
			return nil, 0, store.ErrNotFound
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

	current, err := mount.Media.GetRecordingHLSTarget(ctx, recordingID)
	if err != nil {
		_ = file.Close()
		if errors.Is(err, store.ErrNotFound) {
			return nil, 0, store.ErrNotFound
		}
		return nil, 0, fmt.Errorf("%w: verifying recording TS: %w", errRecordingTSUnavailable, err)
	}
	if !recordingTSStoreMatches(current, storeName) {
		_ = file.Close()
		return nil, 0, store.ErrNotFound
	}
	if current.IngestGeneration != target.IngestGeneration {
		_ = file.Close()
		return nil, 0, errRecordingTSStale
	}
	if current.Kind != target.Kind || current.RelPath != target.RelPath {
		_ = file.Close()
		return nil, 0, store.ErrNotFound
	}
	if target.Kind == store.RecordingHLSInputOriginal && current.ID != target.ID {
		_ = file.Close()
		return nil, 0, store.ErrNotFound
	}
	if target.Kind == store.RecordingHLSInputTemp && current.StoreName != target.StoreName {
		_ = file.Close()
		return nil, 0, store.ErrNotFound
	}
	return file, openedSize, nil
}
