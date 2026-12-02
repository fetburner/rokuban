package streamer

import (
	"bytes"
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

// recordingTSHarness は実 DB の録画と、RecordingTS を置き場 dbtest.StoreName の root に束ねたものを持つ。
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
		// 同じ root を別の置き場名で束ねる。録画の入力が別の置き場に属するかを見るため。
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

// original は commit 済みの原本（世代 gen）を持つ録画を作り、その id を返す。
func (h *recordingTSHarness) original(content []byte, gen int64) int64 {
	h.t.Helper()
	id := dbtest.Recording(h.t, h.pool, func(p *dbtest.RecordingParams) { p.Status = "finished" })
	asset := dbtest.MediaAsset(h.t, h.pool, id, func(p *dbtest.MediaAssetParams) {
		p.RelPath = recordingTSOriginalRel
		p.SizeBytes = int64(len(content))
	})
	if _, err := h.pool.Exec(h.t.Context(), `UPDATE media_assets SET ingest_generation = $2 WHERE id = $1`, asset, gen); err != nil {
		h.t.Fatal(err)
	}
	h.writeFile(recordingTSOriginalRel, content)
	return id
}

// temp は録画中の ingest temp（世代 gen）を持つ録画を作り、その id を返す。
func (h *recordingTSHarness) temp(content []byte, gen int64) int64 {
	h.t.Helper()
	id := dbtest.Recording(h.t, h.pool, func(p *dbtest.RecordingParams) { p.Status = "recording" })
	if err := pgstore.NewMediaInStoreWithoutPolicy(h.pool, dbtest.StoreName).UpsertIngestProgress(h.t.Context(), store.IngestProgress{
		RecordingID: id, WrittenBytes: int64(len(content)), TempRelPath: recordingTSTempRel, TempGeneration: gen,
	}); err != nil {
		h.t.Fatal(err)
	}
	h.writeFile(recordingTSTempRel, content)
	return id
}

func (h *recordingTSHarness) get(method, path string, headers map[string]string) *httptest.ResponseRecorder {
	h.t.Helper()
	req := httptest.NewRequest(method, path, nil)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	return rec
}

func tsURL(store string, id int64, version string) string {
	return fmt.Sprintf("/api/media/stores/%s/recordings/%d/ts/%s", store, id, version)
}

func TestRecordingTSOriginal(t *testing.T) {
	h := newRecordingTSHarness(t)
	content := bytes.Repeat([]byte("0123456789abcdef"), 64) // 1024 bytes
	id := h.original(content, 7)
	path := tsURL(dbtest.StoreName, id, "v7")

	t.Run("full GET returns the committed original unchanged", func(t *testing.T) {
		rec := h.get(http.MethodGet, path, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
		}
		if !bytes.Equal(rec.Body.Bytes(), content) {
			t.Errorf("body differs from the original (%d bytes, want %d)", rec.Body.Len(), len(content))
		}
		if got := rec.Header().Get("Content-Type"); got != "video/MP2T" {
			t.Errorf("Content-Type = %q, want video/MP2T", got)
		}
		if got := rec.Header().Get("Cache-Control"); got != "private, max-age=0, must-revalidate" {
			t.Errorf("Cache-Control = %q, want private, max-age=0, must-revalidate", got)
		}
	})

	t.Run("Range 100-199 returns 206 with exactly those bytes", func(t *testing.T) {
		rec := h.get(http.MethodGet, path, map[string]string{"Range": "bytes=100-199"})
		if rec.Code != http.StatusPartialContent {
			t.Fatalf("status = %d, want 206", rec.Code)
		}
		if !bytes.Equal(rec.Body.Bytes(), content[100:200]) {
			t.Errorf("range body = %q, want %q", rec.Body.Bytes(), content[100:200])
		}
		if got, want := rec.Header().Get("Content-Range"), "bytes 100-199/1024"; got != want {
			t.Errorf("Content-Range = %q, want %q", got, want)
		}
	})

	t.Run("HEAD returns the headers without a body", func(t *testing.T) {
		rec := h.get(http.MethodHead, path, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if got := rec.Header().Get("Content-Length"); got != "1024" {
			t.Errorf("Content-Length = %q, want 1024", got)
		}
		if rec.Body.Len() != 0 {
			t.Errorf("HEAD body length = %d, want 0", rec.Body.Len())
		}
	})
}

func TestRecordingTSTemp(t *testing.T) {
	h := newRecordingTSHarness(t)
	first := []byte("first-ingested-part-")
	id := h.temp(first, 9)
	path := tsURL(dbtest.StoreName, id, "v9")

	rec := h.get(http.MethodGet, path, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	if !bytes.Equal(rec.Body.Bytes(), first) {
		t.Errorf("temp body = %q, want %q", rec.Body.Bytes(), first)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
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
	rec = h.get(http.MethodGet, path, map[string]string{"Range": "bytes=" + strconv.FormatInt(start, 10) + "-"})
	if rec.Code != http.StatusPartialContent {
		t.Fatalf("append range status = %d, want 206", rec.Code)
	}
	if !bytes.Equal(rec.Body.Bytes(), tail) {
		t.Errorf("appended range body = %q, want %q", rec.Body.Bytes(), tail)
	}

	// 末尾ちょうどからの Range は、まだ続きが無いことを表す 416 になる。
	end := start + int64(len(tail))
	rec = h.get(http.MethodGet, path, map[string]string{"Range": "bytes=" + strconv.FormatInt(end, 10) + "-"})
	if rec.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Errorf("Range at end status = %d, want 416", rec.Code)
	}
}

func TestRecordingTSRejects(t *testing.T) {
	h := newRecordingTSHarness(t)
	content := []byte("orig")
	id := h.original(content, 7)
	tempID := h.temp([]byte("temp"), 9)
	trashed := h.original(content, 11)
	if _, err := h.pool.Exec(h.t.Context(), `UPDATE recordings SET deleted_at = now() WHERE id = $1`, trashed); err != nil {
		t.Fatal(err)
	}
	missing := id + 1000

	for _, tc := range []struct {
		name   string
		path   string
		status int
	}{
		{"unknown store", tsURL("nowhere", id, "v7"), http.StatusNotFound},
		{"non-canonical recording id", fmt.Sprintf("/api/media/stores/%s/recordings/0%d/ts/v7", dbtest.StoreName, id), http.StatusNotFound},
		{"version without v", tsURL(dbtest.StoreName, id, "7"), http.StatusNotFound},
		{"non-canonical generation", tsURL(dbtest.StoreName, id, "v07"), http.StatusNotFound},
		{"missing recording", tsURL(dbtest.StoreName, missing, "v7"), http.StatusNotFound},
		{"generation differs for the original", tsURL(dbtest.StoreName, id, "v8"), http.StatusGone},
		{"generation differs for the temp", tsURL(dbtest.StoreName, tempID, "v10"), http.StatusGone},
		{"trashed original", tsURL(dbtest.StoreName, trashed, "v11"), http.StatusNotFound},
		{"original read through another store", tsURL(recordingTSOtherStore, id, "v7"), http.StatusNotFound},
		{"temp read through another store", tsURL(recordingTSOtherStore, tempID, "v9"), http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if rec := h.get(http.MethodGet, tc.path, nil); rec.Code != tc.status {
				t.Errorf("GET %s status = %d, want %d: %s", tc.path, rec.Code, tc.status, rec.Body.String())
			}
		})
	}
}
