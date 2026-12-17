package streamer

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// thumbSmallFixture は本体（thumbnail）と小さい版（thumb_sm、必要なら thumb_xs）の行を置き、ファイルは選んだ分だけ書く。
type thumbSmallFixture struct {
	pool        *pgxpool.Pool
	mediaDir    string
	recordingID int64
	bodyBytes   []byte
	smallBytes  []byte
	srv         *httptest.Server
}

func newThumbSmallFixture(t *testing.T, withSmallRow, withSmallFile bool) thumbSmallFixture {
	t.Helper()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	f := thumbSmallFixture{
		pool:       pool,
		mediaDir:   mediaDir,
		bodyBytes:  []byte{0xFF, 0xD8, 0xFF, 0xD9, 'B'},
		smallBytes: []byte{0xFF, 0xD8, 0xFF, 0xD9, 'S'},
	}
	f.recordingID = dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) { p.Status = "finished" })
	body := fmt.Sprintf("thumbnails/%d.jpg", f.recordingID)
	small := fmt.Sprintf("thumbnails/%d_small.jpg", f.recordingID)
	writeFixtureFile(t, filepath.Join(mediaDir, body), f.bodyBytes)
	dbtest.MediaAsset(t, pool, f.recordingID, func(p *dbtest.MediaAssetParams) {
		p.Kind = store.AssetKindThumbnail
		p.RelPath = body
		p.SizeBytes = int64(len(f.bodyBytes))
	})
	if withSmallRow {
		sourceGeneration := int64(0)
		dbtest.MediaAsset(t, pool, f.recordingID, func(p *dbtest.MediaAssetParams) {
			p.Kind = store.AssetKindThumbSmall
			p.RelPath = small
			p.SizeBytes = int64(len(f.smallBytes))
			p.SmallSourceGeneration = &sourceGeneration // 本体（世代 0）と同じコマ
		})
		if withSmallFile {
			writeFixtureFile(t, filepath.Join(mediaDir, small), f.smallBytes)
		}
	}

	r := chi.NewRouter()
	New(pgstoretest.Media(pool), testStreamerConfig(t, mediaDir)).Mount(r)
	f.srv = httptest.NewServer(r)
	t.Cleanup(f.srv.Close)
	return f
}

func writeFixtureFile(t *testing.T, path string, content []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f thumbSmallFixture) url(query string) string {
	return fmt.Sprintf("%s/api/media/recordings/%d/thumbnail%s", f.srv.URL, f.recordingID, query)
}

// TestRecordingThumbnailSmall_ServesSmallWhenRowIsActive は小さい版の行があれば、size=small で小さい版を返し、
// 無指定では本体を返す。
func TestRecordingThumbnailSmall_ServesSmallWhenRowIsActive(t *testing.T) {
	f := newThumbSmallFixture(t, true, true)

	resp, body := get(t, f.url("?size=small"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("size=small status = %d, want 200", resp.StatusCode)
	}
	if !bytes.Equal(body, f.smallBytes) {
		t.Errorf("size=small body = %q, want the small thumbnail", body)
	}
	if ct := resp.Header.Get("Content-Type"); ct != thumbnailContentType {
		t.Errorf("Content-Type = %q, want %q", ct, thumbnailContentType)
	}

	_, body = get(t, f.url(""), nil)
	if !bytes.Equal(body, f.bodyBytes) {
		t.Errorf("no size body = %q, want the body thumbnail", body)
	}
}

// TestRecordingThumbnailSmall_FallsBackToBodyWithoutRow は小さい版の行が無い録画（既存録画）で、size=small が本体を返すことを確かめる。
func TestRecordingThumbnailSmall_FallsBackToBodyWithoutRow(t *testing.T) {
	f := newThumbSmallFixture(t, false, false)

	resp, body := get(t, f.url("?size=small"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("size=small status = %d, want 200", resp.StatusCode)
	}
	if !bytes.Equal(body, f.bodyBytes) {
		t.Errorf("size=small body = %q, want the body thumbnail", body)
	}
}

// TestRecordingThumbnailSmall_NotFoundWhenRowHasNoFile は行はあるのにファイルが無いとき、本体へ落とさず 404 にする。
// 判定（世代・読めるコピー）は通るので配信の対象で、ファイルの欠落は配信側の 404 になる。
func TestRecordingThumbnailSmall_NotFoundWhenRowHasNoFile(t *testing.T) {
	f := newThumbSmallFixture(t, true, false)

	resp, _ := get(t, f.url("?size=small"), nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("size=small status = %d, want 404 (must not fall back to the body)", resp.StatusCode)
	}
}

// TestRecordingThumbnailSmall_FallsBackToBodyWhenSourceIsStale は小さい版が古い世代の本体から作られたとき、
// 配信せず本体を返すことを確かめる（本体は作り直されて世代が進んでいる）。
func TestRecordingThumbnailSmall_FallsBackToBodyWhenSourceIsStale(t *testing.T) {
	f := newThumbSmallFixture(t, true, true)
	if _, err := f.pool.Exec(context.Background(),
		"UPDATE media_asset_thumb_sm_sources SET source_generation = 7"); err != nil {
		t.Fatal(err)
	}

	resp, body := get(t, f.url("?size=small"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("size=small status = %d, want 200 from the body", resp.StatusCode)
	}
	if !bytes.Equal(body, f.bodyBytes) {
		t.Errorf("size=small body = %q, want the body thumbnail for a stale small thumbnail", body)
	}
}

// TestRecordingThumbnailSmall_NotFoundWhenTrashed はごみ箱の録画を、小さい版でも本体でも 404 にする。
func TestRecordingThumbnailSmall_NotFoundWhenTrashed(t *testing.T) {
	f := newThumbSmallFixture(t, true, true)
	if _, err := f.pool.Exec(context.Background(),
		"UPDATE recordings SET deleted_at = now() WHERE id = $1", f.recordingID); err != nil {
		t.Fatal(err)
	}

	resp, _ := get(t, f.url("?size=small"), nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("trashed size=small status = %d, want 404", resp.StatusCode)
	}
}

// TestRecordingThumbnailSmall_RejectsUnknownSize は未知の size を 400 にし、HEAD も GET と同じ状態を返す。
func TestRecordingThumbnailSmall_RejectsUnknownSize(t *testing.T) {
	f := newThumbSmallFixture(t, true, true)

	resp, _ := get(t, f.url("?size=huge"), nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("size=huge status = %d, want 400", resp.StatusCode)
	}

	req, err := http.NewRequestWithContext(context.Background(), http.MethodHead, f.url("?size=small"), nil)
	if err != nil {
		t.Fatal(err)
	}
	headResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = headResp.Body.Close()
	if headResp.StatusCode != http.StatusOK {
		t.Fatalf("HEAD size=small status = %d, want 200", headResp.StatusCode)
	}
}

// addXSmallRow は行専用の版（thumb_xs）の行とファイルを足し、その中身を返す。
func (f thumbSmallFixture) addXSmallRow(t *testing.T) []byte {
	t.Helper()
	content := []byte{0xFF, 0xD8, 0xFF, 0xD9, 'X'}
	rel := fmt.Sprintf("thumbnails/%d_xsmall.jpg", f.recordingID)
	sourceGeneration := int64(0)
	dbtest.MediaAsset(t, f.pool, f.recordingID, func(p *dbtest.MediaAssetParams) {
		p.Kind = store.AssetKindThumbXSmall
		p.RelPath = rel
		p.SizeBytes = int64(len(content))
		p.SmallSourceGeneration = &sourceGeneration
	})
	writeFixtureFile(t, filepath.Join(f.mediaDir, rel), content)
	return content
}

// TestRecordingThumbnailXSmall_FallsBackInOrder は size=xsmall が thumb_xs、thumb_sm、本体の順に、
// 最初に配信できるものを返すことを確かめる。size=small は thumb_xs を返さない。
func TestRecordingThumbnailXSmall_FallsBackInOrder(t *testing.T) {
	t.Run("only the body", func(t *testing.T) {
		f := newThumbSmallFixture(t, false, false)
		resp, body := get(t, f.url("?size=xsmall"), nil)
		if resp.StatusCode != http.StatusOK || !bytes.Equal(body, f.bodyBytes) {
			t.Fatalf("size=xsmall = (%d, %q), want 200 with the body thumbnail", resp.StatusCode, body)
		}
	})
	t.Run("thumb_sm without thumb_xs", func(t *testing.T) {
		f := newThumbSmallFixture(t, true, true)
		resp, body := get(t, f.url("?size=xsmall"), nil)
		if resp.StatusCode != http.StatusOK || !bytes.Equal(body, f.smallBytes) {
			t.Fatalf("size=xsmall = (%d, %q), want 200 with the small thumbnail", resp.StatusCode, body)
		}
	})
	t.Run("thumb_xs present", func(t *testing.T) {
		f := newThumbSmallFixture(t, true, true)
		xsmall := f.addXSmallRow(t)
		resp, body := get(t, f.url("?size=xsmall"), nil)
		if resp.StatusCode != http.StatusOK || !bytes.Equal(body, xsmall) {
			t.Fatalf("size=xsmall = (%d, %q), want 200 with the row thumbnail", resp.StatusCode, body)
		}
		if ct := resp.Header.Get("Content-Type"); ct != thumbnailContentType {
			t.Errorf("Content-Type = %q, want %q", ct, thumbnailContentType)
		}
		resp, body = get(t, f.url("?size=small"), nil)
		if resp.StatusCode != http.StatusOK || !bytes.Equal(body, f.smallBytes) {
			t.Fatalf("size=small with thumb_xs = (%d, %q), want 200 with the small thumbnail", resp.StatusCode, body)
		}
	})
	t.Run("stale thumb_xs falls back to the body", func(t *testing.T) {
		f := newThumbSmallFixture(t, false, false)
		f.addXSmallRow(t)
		if _, err := f.pool.Exec(context.Background(),
			"UPDATE media_asset_thumb_sm_sources SET source_generation = 7"); err != nil {
			t.Fatal(err)
		}
		resp, body := get(t, f.url("?size=xsmall"), nil)
		if resp.StatusCode != http.StatusOK || !bytes.Equal(body, f.bodyBytes) {
			t.Fatalf("size=xsmall with a stale thumb_xs = (%d, %q), want 200 with the body thumbnail", resp.StatusCode, body)
		}
	})
}
