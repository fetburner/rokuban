package streamer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/originalformat"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/testutil"
)

const (
	recordingTSOriginalRel = "rec/original.ts"
	recordingTSTempRel     = "rec/temp.ts"
	recordingTSOtherStore  = "other-store"
)

type recordingTSHarness struct {
	pool    *pgxpool.Pool
	root    string
	handler http.Handler
}

func newRecordingTSHarness(t *testing.T) *recordingTSHarness {
	t.Helper()
	pool := testutil.SetupDB(t)
	root := t.TempDir()
	h := NewRecordingTS(map[string]RecordingTSMount{
		dbtest.StoreName: {Media: pgstore.NewMediaInStoreWithoutPolicy(pool, dbtest.StoreName), Root: root},
		// 同じ root を別の置き場名で束ねる。入力が別の置き場に属する場合を確認する。
		recordingTSOtherStore: {Media: pgstore.NewMediaInStoreWithoutPolicy(pool, recordingTSOtherStore), Root: root},
	})
	r := chi.NewRouter()
	h.Mount(r)
	return &recordingTSHarness{pool: pool, root: root, handler: r}
}

func (h *recordingTSHarness) writeFile(t *testing.T, rel string, content []byte) {
	t.Helper()
	path := filepath.Join(h.root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatal(err)
	}
}

func (h *recordingTSHarness) original(t *testing.T, content []byte, generation int64) int64 {
	t.Helper()
	id := dbtest.Recording(t, h.pool, func(p *dbtest.RecordingParams) { p.Status = "finished" })
	relPath := fmt.Sprintf("rec/original-%d.ts", id)
	assetID := dbtest.MediaAsset(t, h.pool, id, func(p *dbtest.MediaAssetParams) {
		p.RelPath = relPath
		p.SizeBytes = int64(len(content))
	})
	if generation != 0 {
		if _, err := h.pool.Exec(t.Context(), `UPDATE media_assets SET ingest_generation = $2 WHERE id = $1`, assetID, generation); err != nil {
			t.Fatal(err)
		}
	}
	h.writeFile(t, relPath, content)
	return id
}

func (h *recordingTSHarness) temp(t *testing.T, content []byte, generation int64) int64 {
	t.Helper()
	id := dbtest.Recording(t, h.pool, func(p *dbtest.RecordingParams) { p.Status = "recording" })
	if err := pgstore.NewMediaInStoreWithoutPolicy(h.pool, dbtest.StoreName).UpsertIngestProgress(t.Context(), store.IngestProgress{
		RecordingID: id, WrittenBytes: int64(len(content)), TempRelPath: recordingTSTempRel, TempGeneration: generation,
	}); err != nil {
		t.Fatal(err)
	}
	h.writeFile(t, recordingTSTempRel, content)
	return id
}

func (h *recordingTSHarness) request(t *testing.T, method, path string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, nil)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	return rec
}

func recordingTSURL(storeName string, id int64, version string) string {
	return fmt.Sprintf("/api/media/stores/%s/recordings/%d/ts/%s", storeName, id, version)
}

func TestRecordingTSOriginal(t *testing.T) {
	h := newRecordingTSHarness(t)
	content := bytes.Repeat([]byte("0123456789abcdef"), 64)
	id := h.original(t, content, 7)
	path := recordingTSURL(dbtest.StoreName, id, "v7")

	t.Run("full GET returns the committed original unchanged", func(t *testing.T) {
		resp := h.request(t, http.MethodGet, path, nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
		}
		if !bytes.Equal(resp.Body.Bytes(), content) {
			t.Errorf("body differs from original (%d bytes, want %d)", resp.Body.Len(), len(content))
		}
		if got := resp.Header().Get("Content-Type"); got != "video/MP2T" {
			t.Errorf("Content-Type = %q, want video/MP2T", got)
		}
		if got := resp.Header().Get("Cache-Control"); got != "private, max-age=0, must-revalidate" {
			t.Errorf("Cache-Control = %q, want private, max-age=0, must-revalidate", got)
		}
		if got := resp.Header().Get("X-Accel-Buffering"); got != "no" {
			t.Errorf("X-Accel-Buffering = %q, want no", got)
		}
		if resp.Header().Get("X-Accel-Redirect") != "" {
			t.Errorf("X-Accel-Redirect = %q, want empty", resp.Header().Get("X-Accel-Redirect"))
		}
	})

	t.Run("Range 100-199 returns exactly those bytes", func(t *testing.T) {
		resp := h.request(t, http.MethodGet, path, map[string]string{"Range": "bytes=100-199"})
		if resp.Code != http.StatusPartialContent {
			t.Fatalf("status = %d, want 206", resp.Code)
		}
		if !bytes.Equal(resp.Body.Bytes(), content[100:200]) {
			t.Errorf("range body = %q, want %q", resp.Body.Bytes(), content[100:200])
		}
		if got, want := resp.Header().Get("Content-Range"), "bytes 100-199/1024"; got != want {
			t.Errorf("Content-Range = %q, want %q", got, want)
		}
	})

	t.Run("HEAD returns length and range headers without a body", func(t *testing.T) {
		resp := h.request(t, http.MethodHead, path, nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.Code)
		}
		if got := resp.Header().Get("Content-Length"); got != "1024" {
			t.Errorf("Content-Length = %q, want 1024", got)
		}
		if got := resp.Header().Get("Accept-Ranges"); got != "bytes" {
			t.Errorf("Accept-Ranges = %q, want bytes", got)
		}
		if resp.Body.Len() != 0 {
			t.Errorf("HEAD body length = %d, want 0", resp.Body.Len())
		}
	})

	t.Run("legacy null generation uses canonical v0", func(t *testing.T) {
		zeroID := h.original(t, []byte("legacy"), 0)
		resp := h.request(t, http.MethodGet, recordingTSURL(dbtest.StoreName, zeroID, "v0"), nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
		}
	})
}

func TestRecordingTSTemp(t *testing.T) {
	h := newRecordingTSHarness(t)
	first := []byte("first-ingested-part-")
	id := h.temp(t, first, 9)
	path := recordingTSURL(dbtest.StoreName, id, "v9")

	resp := h.request(t, http.MethodGet, path, nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
	}
	if !bytes.Equal(resp.Body.Bytes(), first) {
		t.Errorf("temp body = %q, want %q", resp.Body.Bytes(), first)
	}
	if got := resp.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("temp Cache-Control = %q, want no-store", got)
	}
	if got := resp.Header().Get("X-Accel-Buffering"); got != "no" {
		t.Errorf("temp X-Accel-Buffering = %q, want no", got)
	}

	// ingest が書き足した後の Range 要求では、追記分が読める。
	tail := []byte("appended-after-the-first-request")
	f, err := os.OpenFile(filepath.Join(h.root, recordingTSTempRel), os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(tail); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	start := int64(len(first))
	resp = h.request(t, http.MethodGet, path, map[string]string{"Range": "bytes=" + strconv.FormatInt(start, 10) + "-"})
	if resp.Code != http.StatusPartialContent {
		t.Fatalf("append range status = %d, want 206", resp.Code)
	}
	if !bytes.Equal(resp.Body.Bytes(), tail) {
		t.Errorf("appended range body = %q, want %q", resp.Body.Bytes(), tail)
	}

	// 末尾ちょうどからの Range は、まだ続きが無いことを表す 416 になる。
	end := start + int64(len(tail))
	resp = h.request(t, http.MethodGet, path, map[string]string{"Range": "bytes=" + strconv.FormatInt(end, 10) + "-"})
	if resp.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Errorf("Range at end status = %d, want 416", resp.Code)
	}
	if got := resp.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("416 Cache-Control = %q, want no-store", got)
	}
}

func TestRecordingTSTempSizeIsFrozenBeforeTargetRecheck(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, filepath.FromSlash(recordingTSTempRel))
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	first := []byte("written-before-open")
	appended := []byte("written-during-recheck")
	if err := os.WriteFile(path, first, 0o600); err != nil {
		t.Fatal(err)
	}
	target := store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputTemp, RelPath: recordingTSTempRel, StoreName: dbtest.StoreName, IngestGeneration: 12}
	media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingPlaybackInput, error) {
		if call == 2 {
			f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
			if err != nil {
				return store.RecordingPlaybackInput{}, err
			}
			if _, err := f.Write(appended); err != nil {
				_ = f.Close()
				return store.RecordingPlaybackInput{}, err
			}
			if err := f.Close(); err != nil {
				return store.RecordingPlaybackInput{}, err
			}
		}
		return target, nil
	}}
	resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v12"), map[string]string{"Range": "bytes=" + strconv.Itoa(len(first)) + "-"})
	if resp.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("range beyond opened size status = %d, want 416 (body %q)", resp.Code, resp.Body.String())
	}
	if media.calls != 2 {
		t.Fatalf("GetRecordingPlaybackInput calls = %d, want 2", media.calls)
	}
}

func TestRecordingTSEmptyTempRangeReturns416(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, filepath.FromSlash(recordingTSTempRel))
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	target := store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputTemp, RelPath: recordingTSTempRel, StoreName: dbtest.StoreName, IngestGeneration: 12}
	media := &recordingTSTargetStore{lookup: func(context.Context, int64, int) (store.RecordingPlaybackInput, error) { return target, nil }}
	resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v12"), map[string]string{"Range": "bytes=0-"})
	if resp.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("empty temp range status = %d, want 416", resp.Code)
	}
	if got := resp.Header().Get("Content-Range"); got != "bytes */0" {
		t.Errorf("Content-Range = %q, want bytes */0", got)
	}
	if got := resp.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("416 Cache-Control = %q, want no-store", got)
	}
	resp = serveRecordingTS(root, media, http.MethodHead, recordingTSURL(dbtest.StoreName, 50, "v12"), map[string]string{"Range": "bytes=0-"})
	if resp.Code != http.StatusRequestedRangeNotSatisfiable || resp.Body.Len() != 0 {
		t.Errorf("empty temp HEAD range = (%d, %d body bytes), want (416, 0)", resp.Code, resp.Body.Len())
	}
}

func TestRecordingTSRejects(t *testing.T) {
	h := newRecordingTSHarness(t)
	content := []byte("original")
	id := h.original(t, content, 7)
	tempID := h.temp(t, []byte("temp"), 9)
	trashedID := h.original(t, content, 11)
	if _, err := h.pool.Exec(t.Context(), `UPDATE recordings SET deleted_at = now() WHERE id = $1`, trashedID); err != nil {
		t.Fatal(err)
	}
	missingID := id + 1000

	for _, tc := range []struct {
		name   string
		path   string
		status int
	}{
		{"unknown store", recordingTSURL("nowhere", id, "v7"), http.StatusNotFound},
		{"non-canonical recording id", fmt.Sprintf("/api/media/stores/%s/recordings/0%d/ts/v7", dbtest.StoreName, id), http.StatusNotFound},
		{"version without v", recordingTSURL(dbtest.StoreName, id, "7"), http.StatusNotFound},
		{"non-canonical generation", recordingTSURL(dbtest.StoreName, id, "v07"), http.StatusNotFound},
		{"missing recording", recordingTSURL(dbtest.StoreName, missingID, "v7"), http.StatusNotFound},
		{"generation differs for original", recordingTSURL(dbtest.StoreName, id, "v8"), http.StatusGone},
		{"generation differs for temp", recordingTSURL(dbtest.StoreName, tempID, "v10"), http.StatusGone},
		{"trashed original", recordingTSURL(dbtest.StoreName, trashedID, "v11"), http.StatusNotFound},
		{"original requested through another store", recordingTSURL(recordingTSOtherStore, id, "v7"), http.StatusNotFound},
		{"temp requested through another store", recordingTSURL(recordingTSOtherStore, tempID, "v9"), http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if resp := h.request(t, http.MethodGet, tc.path, nil); resp.Code != tc.status {
				t.Errorf("GET %s status = %d, want %d: %s", tc.path, resp.Code, tc.status, resp.Body.String())
			}
		})
	}

	t.Run("missing file is not served", func(t *testing.T) {
		missingFileID := dbtest.Recording(t, h.pool)
		assetID := dbtest.MediaAsset(t, h.pool, missingFileID, func(p *dbtest.MediaAssetParams) { p.RelPath = "missing.ts" })
		if _, err := h.pool.Exec(t.Context(), `UPDATE media_assets SET ingest_generation = 13 WHERE id = $1`, assetID); err != nil {
			t.Fatal(err)
		}
		resp := h.request(t, http.MethodGet, recordingTSURL(dbtest.StoreName, missingFileID, "v13"), nil)
		if resp.Code != http.StatusNotFound {
			t.Errorf("missing file status = %d, want 404", resp.Code)
		}
	})
}

func TestRecordingTSRevalidatesOpenedTarget(t *testing.T) {
	root := t.TempDir()
	for _, rel := range []string{recordingTSOriginalRel, recordingTSTempRel} {
		filePath := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(filePath), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filePath, []byte("open target"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name      string
		first     store.RecordingPlaybackInput
		second    store.RecordingPlaybackInput
		secondErr error
		status    int
	}{
		{
			name: "generation changed after open returns 410",
			first: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			second: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 8,
			},
			status: http.StatusGone,
		},
		{
			name: "different original asset with same generation returns 404",
			first: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			second: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputOriginal, ID: 102, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			status: http.StatusNotFound,
		},
		{
			name: "original path changed after open returns 404",
			first: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			second: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: "rec/replaced.ts",
				IngestGeneration: 7,
			},
			status: http.StatusNotFound,
		},
		{
			name: "original input changed to temp after open returns 404",
			first: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			second: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputTemp, RelPath: recordingTSOriginalRel,
				StoreName: dbtest.StoreName, IngestGeneration: 7,
			},
			status: http.StatusNotFound,
		},
		{
			name: "temp store changed after open returns 404",
			first: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputTemp, RelPath: recordingTSTempRel,
				StoreName: dbtest.StoreName, IngestGeneration: 7,
			},
			second: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputTemp, RelPath: recordingTSTempRel,
				StoreName: recordingTSOtherStore, IngestGeneration: 7,
			},
			status: http.StatusNotFound,
		},
		{
			name: "target removed after open returns 404",
			first: store.RecordingPlaybackInput{
				Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			secondErr: store.ErrNotFound,
			status:    http.StatusNotFound,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingPlaybackInput, error) {
				if call == 1 {
					return tc.first, nil
				}
				return tc.second, tc.secondErr
			}}
			storeName := dbtest.StoreName
			path := recordingTSURL(storeName, 50, "v7")
			if tc.first.Kind == store.RecordingPlaybackInputTemp {
				path = recordingTSURL(tc.first.StoreName, 50, "v7")
			}
			resp := serveRecordingTS(root, media, http.MethodGet, path, nil)
			if resp.Code != tc.status {
				t.Errorf("status = %d, want %d: %s", resp.Code, tc.status, resp.Body.String())
			}
			if media.calls != 2 {
				t.Errorf("GetRecordingPlaybackInput calls = %d, want 2", media.calls)
			}
		})
	}
}

func TestRecordingTSRejectsUnsafeRelativePath(t *testing.T) {
	root := t.TempDir()
	outside := filepath.Join(filepath.Dir(root), "recording-ts-outside.ts")
	if err := os.WriteFile(outside, []byte("must not be served"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(outside) })
	media := &recordingTSTargetStore{lookup: func(context.Context, int64, int) (store.RecordingPlaybackInput, error) {
		return store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: "../recording-ts-outside.ts", IngestGeneration: 7}, nil
	}}
	resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v7"), nil)
	if resp.Code != http.StatusNotFound {
		t.Fatalf("unsafe relative path status = %d, want 404", resp.Code)
	}
	if resp.Body.String() == "must not be served" {
		t.Fatal("served a path outside the mounted media root")
	}
}

func TestRecordingTSDatabaseErrorsAreRetryable(t *testing.T) {
	root := t.TempDir()
	filePath := filepath.Join(root, filepath.FromSlash(recordingTSOriginalRel))
	if err := os.MkdirAll(filepath.Dir(filePath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filePath, []byte("open target"), 0o600); err != nil {
		t.Fatal(err)
	}
	target := store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel, IngestGeneration: 7}

	for _, failureCall := range []int{1, 2} {
		t.Run(fmt.Sprintf("lookup %d", failureCall), func(t *testing.T) {
			media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingPlaybackInput, error) {
				if call == failureCall {
					return store.RecordingPlaybackInput{}, errors.New("database unavailable")
				}
				return target, nil
			}}
			resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v7"), nil)
			if resp.Code != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503: %s", resp.Code, resp.Body.String())
			}
			if got := resp.Header().Get("Retry-After"); got != "1" {
				t.Errorf("Retry-After = %q, want 1", got)
			}
		})
	}
}

type recordingTSTargetStore struct {
	calls  int
	lookup func(context.Context, int64, int) (store.RecordingPlaybackInput, error)
}

func (s *recordingTSTargetStore) GetRecordingPlaybackInput(ctx context.Context, recordingID int64) (store.RecordingPlaybackInput, error) {
	s.calls++
	return s.lookup(ctx, recordingID, s.calls)
}

func serveRecordingTS(root string, media recordingTSTargets, method, path string, headers map[string]string) *httptest.ResponseRecorder {
	router := chi.NewRouter()
	NewRecordingTS(map[string]RecordingTSMount{dbtest.StoreName: {Media: media, Root: root}}).Mount(router)
	req := httptest.NewRequest(method, path, nil)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// writeRecordingTSRootFile は media root の rel に content を書く。
func writeRecordingTSRootFile(t *testing.T, root, rel string, content []byte) {
	t.Helper()
	path := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestRecordingTSTempPromotedToOriginal は、temp を開いた後に commit で原本へ切り替わった入力を確かめる。
// 開いた fd が原本の canonical パスと同じ inode なら temp として 200 で返す。別ファイルなら 404 にする。
// 壊し方: openRecordingTS の sameRecordingTSInput で SameFile の判定を外すと、hard link の行が 404 に落ちる。
func TestRecordingTSTempPromotedToOriginal(t *testing.T) {
	temp := store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputTemp, RelPath: recordingTSTempRel, StoreName: dbtest.StoreName, IngestGeneration: 7}
	original := store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel, IngestGeneration: 7}
	content := []byte("temp-bytes-then-committed")

	t.Run("hard link of the opened temp is served as temp", func(t *testing.T) {
		root := t.TempDir()
		writeRecordingTSRootFile(t, root, recordingTSTempRel, content)
		if err := os.Link(filepath.Join(root, filepath.FromSlash(recordingTSTempRel)), filepath.Join(root, filepath.FromSlash(recordingTSOriginalRel))); err != nil {
			t.Fatal(err)
		}
		media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingPlaybackInput, error) {
			if call == 1 {
				return temp, nil
			}
			return original, nil
		}}
		resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v7"), nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
		}
		if !bytes.Equal(resp.Body.Bytes(), content) {
			t.Errorf("body = %q, want %q", resp.Body.Bytes(), content)
		}
		if got := resp.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("Cache-Control = %q, want no-store", got)
		}
	})

	t.Run("a separate file at the original path returns 404", func(t *testing.T) {
		root := t.TempDir()
		writeRecordingTSRootFile(t, root, recordingTSTempRel, content)
		writeRecordingTSRootFile(t, root, recordingTSOriginalRel, content)
		media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingPlaybackInput, error) {
			if call == 1 {
				return temp, nil
			}
			return original, nil
		}}
		resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v7"), nil)
		if resp.Code != http.StatusNotFound {
			t.Errorf("status = %d, want 404: %s", resp.Code, resp.Body.String())
		}
	})
}

// TestRecordingTSRetriesTempRemovedAfterCommit は、開く前に commit と temp の unlink が重なった要求を確かめる。
// 1 回だけ引き直して原本を返す。引き直しても temp のままなら、本当の不整合として WARN を出して 404 にする。
// 壊し方: Serve の errRecordingTSMissing の再試行を外すと、原本が残っていても 404 になる。
func TestRecordingTSRetriesTempRemovedAfterCommit(t *testing.T) {
	temp := store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputTemp, RelPath: recordingTSTempRel, StoreName: dbtest.StoreName, IngestGeneration: 7}
	original := store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel, SizeBytes: 15, IngestGeneration: 7}
	content := []byte("committed-bytes")

	t.Run("re-lookup finds the committed original", func(t *testing.T) {
		root := t.TempDir()
		writeRecordingTSRootFile(t, root, recordingTSOriginalRel, content)
		logs := captureSlog(t)
		media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingPlaybackInput, error) {
			if call == 1 {
				return temp, nil
			}
			return original, nil
		}}
		resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v7"), nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
		}
		if !bytes.Equal(resp.Body.Bytes(), content) {
			t.Errorf("body = %q, want %q", resp.Body.Bytes(), content)
		}
		if got := resp.Header().Get("Cache-Control"); got != "private, max-age=0, must-revalidate" {
			t.Errorf("Cache-Control = %q, want the original policy", got)
		}
		if strings.Contains(logs.String(), "target file is missing") {
			t.Errorf("log output = %q, want no missing-file WARN for a commit race", logs.String())
		}
		if media.calls != 3 {
			t.Errorf("GetRecordingPlaybackInput calls = %d, want 3 (first lookup, re-lookup, revalidation)", media.calls)
		}
	})

	t.Run("temp still missing on re-lookup returns 404 with WARN", func(t *testing.T) {
		root := t.TempDir()
		logs := captureSlog(t)
		media := &recordingTSTargetStore{lookup: func(context.Context, int64, int) (store.RecordingPlaybackInput, error) { return temp, nil }}
		resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v7"), nil)
		if resp.Code != http.StatusNotFound {
			t.Errorf("status = %d, want 404: %s", resp.Code, resp.Body.String())
		}
		if !strings.Contains(logs.String(), "target file is missing") {
			t.Errorf("log output = %q, want the missing-file WARN", logs.String())
		}
		if media.calls != 2 {
			t.Errorf("GetRecordingPlaybackInput calls = %d, want 2 (no further retry)", media.calls)
		}
	})
}

// TestRecordingTSOriginalSizeMismatchIsLoggedAndServed は、コミットしたサイズと実ファイルが違う原本を確かめる。
// 配信は続け、/file と同じ WARN を出す。
// 壊し方: Serve の size 照合を外すと、WARN が出ずに 200 だけになる。
func TestRecordingTSOriginalSizeMismatchIsLoggedAndServed(t *testing.T) {
	root := t.TempDir()
	content := []byte("actual-bytes-on-disk")
	writeRecordingTSRootFile(t, root, recordingTSOriginalRel, content)
	logs := captureSlog(t)
	media := &recordingTSTargetStore{lookup: func(context.Context, int64, int) (store.RecordingPlaybackInput, error) {
		return store.RecordingPlaybackInput{Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel, SizeBytes: 999, IngestGeneration: 7}, nil
	}}
	resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v7"), nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
	}
	if !bytes.Equal(resp.Body.Bytes(), content) {
		t.Errorf("body = %q, want %q", resp.Body.Bytes(), content)
	}
	if !strings.Contains(logs.String(), "file size differs from the committed size") {
		t.Errorf("log output = %q, want the size-mismatch WARN", logs.String())
	}
}

// TestRecordingTSRefusesFormatWithoutBroadcastTSPlayback は、入力の形式がブラウザの放送 TS
// 再生に対応しないとき、入力を引かずに 404 を返すことを固定する。TS の MIME で未対応の形式を
// 配らないためである。
// 壊し方: Serve の Playback の判定を外すと、第二形式でも 200 と TS の MIME が返って落ちる。
// Committed 側の Content-Type を ContentTypeTS 以外にしても落ちる。
func TestRecordingTSRefusesFormatWithoutBroadcastTSPlayback(t *testing.T) {
	root := t.TempDir()
	writeRecordingTSRootFile(t, root, recordingTSOriginalRel, []byte("second format bytes"))
	media := &recordingTSTargetStore{lookup: func(context.Context, int64, int) (store.RecordingPlaybackInput, error) {
		return store.RecordingPlaybackInput{
			Kind: store.RecordingPlaybackInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
			StoreName: dbtest.StoreName, SizeBytes: int64(len("second format bytes")), IngestGeneration: 1,
		}, nil
	}}
	for _, tc := range []struct {
		format   originalformat.Format
		wantCode int
	}{
		{format: originalformat.Committed, wantCode: http.StatusOK},
		{format: "x-rokuban-test-second", wantCode: http.StatusNotFound},
	} {
		t.Run(string(tc.format), func(t *testing.T) {
			media.calls = 0
			h := NewRecordingTS(map[string]RecordingTSMount{dbtest.StoreName: {Media: media, Root: root}})
			h.format = tc.format
			router := chi.NewRouter()
			h.Mount(router)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, recordingTSURL(dbtest.StoreName, 7, "v1"), nil))
			if rec.Code != tc.wantCode {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantCode)
			}
			if tc.wantCode == http.StatusOK {
				if got := rec.Header().Get("Content-Type"); got != originalformat.ContentTypeTS {
					t.Errorf("Content-Type = %q, want %q", got, originalformat.ContentTypeTS)
				}
			} else {
				if got := rec.Header().Get("Content-Type"); got == originalformat.ContentTypeTS {
					t.Errorf("Content-Type = %q for an unsupported format", got)
				}
				if media.calls != 0 {
					t.Errorf("looked up the input %d times for an unsupported format", media.calls)
				}
			}
		})
	}
}
