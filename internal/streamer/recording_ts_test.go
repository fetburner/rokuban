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
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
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
	t       *testing.T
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
	return &recordingTSHarness{t: t, pool: pool, root: root, handler: r}
}

func (h *recordingTSHarness) writeFile(rel string, content []byte) {
	h.t.Helper()
	path := filepath.Join(h.root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		h.t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0o600); err != nil {
		h.t.Fatal(err)
	}
}

func (h *recordingTSHarness) original(content []byte, generation int64) int64 {
	h.t.Helper()
	id := dbtest.Recording(h.t, h.pool, func(p *dbtest.RecordingParams) { p.Status = "finished" })
	relPath := fmt.Sprintf("rec/original-%d.ts", id)
	assetID := dbtest.MediaAsset(h.t, h.pool, id, func(p *dbtest.MediaAssetParams) {
		p.RelPath = relPath
		p.SizeBytes = int64(len(content))
	})
	if generation != 0 {
		if _, err := h.pool.Exec(h.t.Context(), `UPDATE media_assets SET ingest_generation = $2 WHERE id = $1`, assetID, generation); err != nil {
			h.t.Fatal(err)
		}
	}
	h.writeFile(relPath, content)
	return id
}

func (h *recordingTSHarness) temp(content []byte, generation int64) int64 {
	h.t.Helper()
	id := dbtest.Recording(h.t, h.pool, func(p *dbtest.RecordingParams) { p.Status = "recording" })
	if err := pgstore.NewMediaInStoreWithoutPolicy(h.pool, dbtest.StoreName).UpsertIngestProgress(h.t.Context(), store.IngestProgress{
		RecordingID: id, WrittenBytes: int64(len(content)), TempRelPath: recordingTSTempRel, TempGeneration: generation,
	}); err != nil {
		h.t.Fatal(err)
	}
	h.writeFile(recordingTSTempRel, content)
	return id
}

func (h *recordingTSHarness) request(method, path string, headers map[string]string) *httptest.ResponseRecorder {
	h.t.Helper()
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
	id := h.original(content, 7)
	path := recordingTSURL(dbtest.StoreName, id, "v7")

	t.Run("full GET returns the committed original unchanged", func(t *testing.T) {
		resp := h.request(http.MethodGet, path, nil)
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
		if resp.Header().Get("X-Accel-Redirect") != "" {
			t.Errorf("X-Accel-Redirect = %q, want empty", resp.Header().Get("X-Accel-Redirect"))
		}
	})

	t.Run("Range 100-199 returns exactly those bytes", func(t *testing.T) {
		resp := h.request(http.MethodGet, path, map[string]string{"Range": "bytes=100-199"})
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
		resp := h.request(http.MethodHead, path, nil)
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
		zeroID := h.original([]byte("legacy"), 0)
		resp := h.request(http.MethodGet, recordingTSURL(dbtest.StoreName, zeroID, "v0"), nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
		}
	})
}

func TestRecordingTSTemp(t *testing.T) {
	h := newRecordingTSHarness(t)
	first := []byte("first-ingested-part-")
	id := h.temp(first, 9)
	path := recordingTSURL(dbtest.StoreName, id, "v9")

	resp := h.request(http.MethodGet, path, nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
	}
	if !bytes.Equal(resp.Body.Bytes(), first) {
		t.Errorf("temp body = %q, want %q", resp.Body.Bytes(), first)
	}
	if got := resp.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("temp Cache-Control = %q, want no-store", got)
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
	resp = h.request(http.MethodGet, path, map[string]string{"Range": "bytes=" + strconv.FormatInt(start, 10) + "-"})
	if resp.Code != http.StatusPartialContent {
		t.Fatalf("append range status = %d, want 206", resp.Code)
	}
	if !bytes.Equal(resp.Body.Bytes(), tail) {
		t.Errorf("appended range body = %q, want %q", resp.Body.Bytes(), tail)
	}

	// 末尾ちょうどからの Range は、まだ続きが無いことを表す 416 になる。
	end := start + int64(len(tail))
	resp = h.request(http.MethodGet, path, map[string]string{"Range": "bytes=" + strconv.FormatInt(end, 10) + "-"})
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
	target := store.RecordingHLSInputTarget{Kind: store.RecordingHLSInputTemp, RelPath: recordingTSTempRel, StoreName: dbtest.StoreName, IngestGeneration: 12}
	media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingHLSInputTarget, error) {
		if call == 2 {
			f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
			if err != nil {
				return store.RecordingHLSInputTarget{}, err
			}
			if _, err := f.Write(appended); err != nil {
				_ = f.Close()
				return store.RecordingHLSInputTarget{}, err
			}
			if err := f.Close(); err != nil {
				return store.RecordingHLSInputTarget{}, err
			}
		}
		return target, nil
	}}
	resp := serveRecordingTS(root, media, http.MethodGet, recordingTSURL(dbtest.StoreName, 50, "v12"), map[string]string{"Range": "bytes=" + strconv.Itoa(len(first)) + "-"})
	if resp.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("range beyond opened size status = %d, want 416 (body %q)", resp.Code, resp.Body.String())
	}
	if media.calls != 2 {
		t.Fatalf("GetRecordingHLSTarget calls = %d, want 2", media.calls)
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
	target := store.RecordingHLSInputTarget{Kind: store.RecordingHLSInputTemp, RelPath: recordingTSTempRel, StoreName: dbtest.StoreName, IngestGeneration: 12}
	media := &recordingTSTargetStore{lookup: func(context.Context, int64, int) (store.RecordingHLSInputTarget, error) { return target, nil }}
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
	id := h.original(content, 7)
	tempID := h.temp([]byte("temp"), 9)
	trashedID := h.original(content, 11)
	if _, err := h.pool.Exec(h.t.Context(), `UPDATE recordings SET deleted_at = now() WHERE id = $1`, trashedID); err != nil {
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
			if resp := h.request(http.MethodGet, tc.path, nil); resp.Code != tc.status {
				t.Errorf("GET %s status = %d, want %d: %s", tc.path, resp.Code, tc.status, resp.Body.String())
			}
		})
	}

	t.Run("missing file is not served", func(t *testing.T) {
		missingFileID := dbtest.Recording(t, h.pool)
		assetID := dbtest.MediaAsset(t, h.pool, missingFileID, func(p *dbtest.MediaAssetParams) { p.RelPath = "missing.ts" })
		if _, err := h.pool.Exec(h.t.Context(), `UPDATE media_assets SET ingest_generation = 13 WHERE id = $1`, assetID); err != nil {
			t.Fatal(err)
		}
		resp := h.request(http.MethodGet, recordingTSURL(dbtest.StoreName, missingFileID, "v13"), nil)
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
		first     store.RecordingHLSInputTarget
		second    store.RecordingHLSInputTarget
		secondErr error
		status    int
	}{
		{
			name: "generation changed after open returns 410",
			first: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			second: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 8,
			},
			status: http.StatusGone,
		},
		{
			name: "different original asset with same generation returns 404",
			first: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			second: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputOriginal, ID: 102, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			status: http.StatusNotFound,
		},
		{
			name: "original path changed after open returns 404",
			first: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			second: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: "rec/replaced.ts",
				IngestGeneration: 7,
			},
			status: http.StatusNotFound,
		},
		{
			name: "input kind changed after open returns 404",
			first: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			second: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputTemp, RelPath: recordingTSOriginalRel,
				StoreName: dbtest.StoreName, IngestGeneration: 7,
			},
			status: http.StatusNotFound,
		},
		{
			name: "temp store changed after open returns 404",
			first: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputTemp, RelPath: recordingTSTempRel,
				StoreName: dbtest.StoreName, IngestGeneration: 7,
			},
			second: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputTemp, RelPath: recordingTSTempRel,
				StoreName: recordingTSOtherStore, IngestGeneration: 7,
			},
			status: http.StatusNotFound,
		},
		{
			name: "target removed after open returns 404",
			first: store.RecordingHLSInputTarget{
				Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: recordingTSOriginalRel,
				IngestGeneration: 7,
			},
			secondErr: store.ErrNotFound,
			status:    http.StatusNotFound,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingHLSInputTarget, error) {
				if call == 1 {
					return tc.first, nil
				}
				return tc.second, tc.secondErr
			}}
			storeName := dbtest.StoreName
			path := recordingTSURL(storeName, 50, "v7")
			if tc.first.Kind == store.RecordingHLSInputTemp {
				path = recordingTSURL(tc.first.StoreName, 50, "v7")
			}
			resp := serveRecordingTS(root, media, http.MethodGet, path, nil)
			if resp.Code != tc.status {
				t.Errorf("status = %d, want %d: %s", resp.Code, tc.status, resp.Body.String())
			}
			if media.calls != 2 {
				t.Errorf("GetRecordingHLSTarget calls = %d, want 2", media.calls)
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
	media := &recordingTSTargetStore{lookup: func(context.Context, int64, int) (store.RecordingHLSInputTarget, error) {
		return store.RecordingHLSInputTarget{Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: "../recording-ts-outside.ts", IngestGeneration: 7}, nil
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
	target := store.RecordingHLSInputTarget{Kind: store.RecordingHLSInputOriginal, ID: 101, RelPath: recordingTSOriginalRel, IngestGeneration: 7}

	for _, failureCall := range []int{1, 2} {
		t.Run(fmt.Sprintf("lookup %d", failureCall), func(t *testing.T) {
			media := &recordingTSTargetStore{lookup: func(_ context.Context, _ int64, call int) (store.RecordingHLSInputTarget, error) {
				if call == failureCall {
					return store.RecordingHLSInputTarget{}, errors.New("database unavailable")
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
	lookup func(context.Context, int64, int) (store.RecordingHLSInputTarget, error)
}

func (s *recordingTSTargetStore) GetRecordingHLSTarget(ctx context.Context, recordingID int64) (store.RecordingHLSInputTarget, error) {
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
