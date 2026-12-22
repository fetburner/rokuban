package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/chapters"
	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

func chaptersURL(base string, id int64) string {
	return fmt.Sprintf("%s/api/recordings/%d/chapters", base, id)
}

func chapterReviewURL(base string, id int64) string {
	return fmt.Sprintf("%s/api/recordings/%d/chapter-review", base, id)
}

func strPtr(s string) *string { return &s }

// withChapters は章の編集契約と CM 検出の有効・無効を与える。
func withChapters(pool *pgxpool.Pool, cmDetectEnabled bool) func(*RouterConfig) {
	return func(c *RouterConfig) {
		c.ChapterStore = pgstoretest.Analysis(pool)
		c.CMDetectEnabled = cmDetectEnabled
	}
}

// doChapters はボディ付きのリクエストを投げる。t.Fatal を呼ばないので
// ゴルーチンからも使える（並行テスト参照）。
func doChapters(method, url string, body any) (*http.Response, error) {
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return http.DefaultClient.Do(req)
}

// editsURL は GET 用の URL から PUT / DELETE 用（chapter-edits）の URL を作る。
func editsURL(url string) string {
	return strings.TrimSuffix(url, "/chapters") + "/chapter-edits"
}

// putChapters はクライアントと同じく GET で版を取ってからタイムライン全体を PUT する。
func putChapters(t *testing.T, url string, spans []ChapterSpan) *http.Response {
	t.Helper()
	return putChaptersWithVersion(t, url, getChapters(t, url).Version, spans)
}

// putChaptersWithVersion は版を指定して PUT する（古い版の再現に使う）。
func putChaptersWithVersion(t *testing.T, url, version string, spans []ChapterSpan) *http.Response {
	t.Helper()
	resp, err := doChapters(http.MethodPut, editsURL(url), ChapterEditsInput{Version: version, Spans: spans})
	if err != nil {
		t.Fatalf("PUT %s: %v", url, err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func getChapters(t *testing.T, url string) RecordingChapters {
	t.Helper()
	return GetJSON[RecordingChapters](t, url)
}

// enableCMDetect は録画の policy 行を作り cm_detect を立てる。
func enableCMDetect(t *testing.T, pool *pgxpool.Pool, id int64) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `
INSERT INTO recording_processing_policy (recording_id, keep_original, encode_profiles, cm_detect)
VALUES ($1, 'always', '{}', true)
ON CONFLICT (recording_id) DO UPDATE SET cm_detect = true`, id); err != nil {
		t.Fatalf("enabling CM detection: %v", err)
	}
}

func TestGetRecordingChapters_AutoLayerReturnsCMAsCutSpans(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "自動層", time.Now().Truncate(time.Second), "finished", 981
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)
	saveCMDetectionForTest(t, context.Background(), pool, id, chapters.Range{StartMs: 1000, EndMs: 2000})

	got := getChapters(t, chaptersURL(srv.URL, id))
	if got.Source != Auto {
		t.Fatalf("source = %q, want auto", got.Source)
	}
	want := []ChapterSpan{{StartMs: 1001, EndMs: 2002, Label: strPtr("CM"), Cut: true}}
	if len(got.Spans) != 1 || got.Spans[0].StartMs != want[0].StartMs ||
		got.Spans[0].EndMs != want[0].EndMs || got.Spans[0].Cut != true ||
		got.Spans[0].Label == nil || *got.Spans[0].Label != "CM" {
		t.Fatalf("spans = %+v, want %+v", got.Spans, want)
	}
}

func TestGetRecordingChapterReview_ReturnsMaterialsAndLatestAutoLayerAfterAdoption(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))
	ctx := context.Background()
	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "検出レビュー", time.Now().Truncate(time.Second), "finished", 1091
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)
	det := pgstoretest.Analysis(pool)
	attempt, shouldRun, err := det.BeginAttempt(ctx, id, 3)
	if err != nil || !shouldRun {
		t.Fatalf("BeginAttempt() = %#v, %v", attempt, err)
	}
	saved, err := det.SaveDetection(ctx, attempt, []chapters.Range{{StartMs: 1000, EndMs: 7000}}, store.CMDetectionMaterial{
		LogoRanges: []chapters.Range{{StartMs: 1000, EndMs: 6001}},
		Elements:   []chapters.CMElement{{StartMs: 1000, EndMs: 7000, ErrorFrames: 6, Label: ":CM"}},
	})
	if err != nil || !saved {
		t.Fatalf("SaveDetection() = %v, %v", saved, err)
	}

	url := chaptersURL(srv.URL, id)
	// ユーザー区間は自動検出（autoSpans 1001–7007）と重ならない値にする。同じ値だと
	// autoSpans がユーザー層を返す誤りを区別できない。
	if response := putChapters(t, url, []ChapterSpan{{StartMs: 20020, EndMs: 25025, Cut: true}}); response.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT status = %d, want 204", response.StatusCode)
	}
	got := GetJSON[RecordingChapterReview](t, chapterReviewURL(srv.URL, id))
	if !got.MaterialsAvailable {
		t.Fatal("MaterialsAvailable = false, want true")
	}
	if len(got.LogoRanges) != 1 || got.LogoRanges[0].StartMs != 1000 || got.LogoRanges[0].EndMs != 6001 {
		t.Fatalf("logoRanges = %#v", got.LogoRanges)
	}
	if len(got.AutoSpans) != 1 || got.AutoSpans[0].StartMs != 1001 || got.AutoSpans[0].EndMs != 7007 {
		t.Fatalf("autoSpans = %#v, want latest detector result", got.AutoSpans)
	}
	if len(got.Candidates) != 2 || got.Candidates[0].Kind != "overcut_logo" || got.Candidates[1].Kind != "overcut_grid" {
		t.Fatalf("candidates = %#v", got.Candidates)
	}

	// 確認済みの後に再検出する。結果が残っている録画には保存できないので、再試行で
	// 結果を消してから書く。autoSpans は最新の検出結果に変わり、GET はユーザー層のまま。
	if _, err := det.RetryDetection(ctx, id); err != nil {
		t.Fatal(err)
	}
	saveCMDetectionForTest(t, ctx, pool, id, chapters.Range{StartMs: 12000, EndMs: 19000})
	again := GetJSON[RecordingChapterReview](t, chapterReviewURL(srv.URL, id))
	if len(again.AutoSpans) != 1 || again.AutoSpans[0].StartMs != 12012 || again.AutoSpans[0].EndMs != 18986 {
		t.Fatalf("autoSpans after re-detection = %#v, want the latest detector result 12012-18986", again.AutoSpans)
	}
	after := getChapters(t, url)
	if after.Source != User || len(after.Spans) != 1 || after.Spans[0].StartMs != 20020 || after.Spans[0].EndMs != 25025 {
		t.Fatalf("GET /chapters after re-detection = source %q spans %+v, want user 20020-25025", after.Source, after.Spans)
	}
}

func TestGetRecordingChapterReview_OldDetectionHasNoMaterials(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))
	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "旧い検出", time.Now().Truncate(time.Second), "finished", 1092
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)
	saveCMDetectionForTest(t, context.Background(), pool, id, chapters.Range{StartMs: 1000, EndMs: 2000})
	if _, err := pool.Exec(context.Background(), `UPDATE recording_cm_detections SET logo_ranges = NULL, structure_elements = NULL WHERE recording_id = $1`, id); err != nil {
		t.Fatalf("clearing review material to model a pre-migration detection: %v", err)
	}
	got := GetJSON[RecordingChapterReview](t, chapterReviewURL(srv.URL, id))
	if got.MaterialsAvailable {
		t.Fatal("MaterialsAvailable = true, want false for a detection without review materials")
	}
	if got.Candidates == nil || len(got.Candidates) != 0 {
		t.Fatalf("candidates = %#v, want empty array", got.Candidates)
	}
}

func TestGetRecordingChapterReview_EmptyCandidateSetHasMaterials(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))
	ctx := context.Background()
	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "候補なし", time.Now().Truncate(time.Second), "finished", 1093
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)
	det := pgstoretest.Analysis(pool)
	attempt, shouldRun, err := det.BeginAttempt(ctx, id, 3)
	if err != nil || !shouldRun {
		t.Fatalf("BeginAttempt() = %#v, %v", attempt, err)
	}
	saved, err := det.SaveDetection(ctx, attempt, nil, store.CMDetectionMaterial{})
	if err != nil || !saved {
		t.Fatalf("SaveDetection() = %v, %v", saved, err)
	}
	got := GetJSON[RecordingChapterReview](t, chapterReviewURL(srv.URL, id))
	if !got.MaterialsAvailable {
		t.Fatal("MaterialsAvailable = false, want true")
	}
	if got.Candidates == nil || len(got.Candidates) != 0 {
		t.Fatalf("candidates = %#v, want empty array", got.Candidates)
	}
}

func TestGetRecordingChapters_DropsImplausibleAutoLayer(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "壊れた検出", time.Now().Truncate(time.Second), "finished", 982
	})
	enableCMDetect(t, pool, id)
	// 30 分の録画の 29 分が CM という検出。壊れているので CM 無しとして返す。
	presentOriginalForTest(t, pool, id)
	saveCMDetectionForTest(t, context.Background(), pool, id, chapters.Range{StartMs: 1000, EndMs: 1740000})

	got := getChapters(t, chaptersURL(srv.URL, id))
	if len(got.Spans) != 0 {
		t.Fatalf("spans = %+v, want none (implausible detection must be dropped)", got.Spans)
	}
	if got.Source != Auto {
		t.Fatalf("source = %q, want auto", got.Source)
	}
}

func TestPutRecordingChapterEdits_AdoptsAndIgnoresRedetection(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "引き取り", time.Now().Truncate(time.Second), "finished", 983
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)
	saveCMDetectionForTest(t, context.Background(), pool, id, chapters.Range{StartMs: 1000, EndMs: 2000})

	// クライアントは GET の結果（自動層）をそのまま送る = 引き取り。
	before := getChapters(t, chaptersURL(srv.URL, id))
	resp := putChapters(t, chaptersURL(srv.URL, id), before.Spans)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT status = %d, want 204", resp.StatusCode)
	}

	// 再検出がまったく違う境界を書いても、GET はユーザー層を返し続ける。
	// 結果が残っている録画には保存できないので、再試行で結果を消してから書く。
	if _, err := pgstoretest.Analysis(pool).RetryDetection(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	saveCMDetectionForTest(t, context.Background(), pool, id, chapters.Range{StartMs: 12000, EndMs: 19000})

	after := getChapters(t, chaptersURL(srv.URL, id))
	if after.Source != User {
		t.Fatalf("source = %q, want user", after.Source)
	}
	if len(after.Spans) != 1 || after.Spans[0].StartMs != 1001 || after.Spans[0].EndMs != 2002 {
		t.Fatalf("spans after re-detection = %+v, want the adopted spans unchanged", after.Spans)
	}
}

func TestPutRecordingChapterEdits_RejectsWhileDetectionIsPending(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "検出中", time.Now().Truncate(time.Second), "finished", 984
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)

	resp := putChapters(t, chaptersURL(srv.URL, id), []ChapterSpan{{StartMs: 0, EndMs: 1001, Cut: true}})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("PUT while detecting status = %d, want 409", resp.StatusCode)
	}

	// 終端の失敗行があれば引き取れる（自動層は空 = CM 無しという主張）。
	attempt := startCMDetectionAttemptForTest(t, context.Background(), pool, id)
	markCMDetectionFailureForTest(t, context.Background(), pool, attempt, nil, "detector unavailable")
	resp = putChapters(t, chaptersURL(srv.URL, id), []ChapterSpan{{StartMs: 0, EndMs: 1001, Cut: true}})
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT after terminal failure status = %d, want 204", resp.StatusCode)
	}
}

func TestPutRecordingChapterEdits_WaitsAfterQuickCMDetectionReenable(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))
	ctx := context.Background()

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "再有効化後の検出待ち", time.Now().Truncate(time.Second), "finished", 987
	})
	enableCMDetect(t, pool, id)
	dbtest.MediaAsset(t, pool, id)
	attempt := startCMDetectionAttemptForTest(t, ctx, pool, id)
	message := "previous policy generation failed"
	markCMDetectionFailureForTest(t, ctx, pool, attempt, nil, message)

	url := chaptersURL(srv.URL, id)
	before := getChapters(t, url)
	if before.DetectionPending {
		t.Fatal("final failure was reported as pending before the policy changed")
	}
	toggleCMDetectionForTest(t, ctx, pool, id, false)
	toggleCMDetectionForTest(t, ctx, pool, id, true)
	after := getChapters(t, url)
	if !after.DetectionPending {
		t.Fatal("chapter GET did not report detection pending after quick re-enable")
	}
	if after.Version == before.Version {
		t.Fatalf("chapter version after re-enable = %q, unchanged from previous failure", after.Version)
	}

	resp := putChapters(t, url, []ChapterSpan{{StartMs: 0, EndMs: 1001, Cut: true}})
	if resp.StatusCode != http.StatusConflict {
		body := decodeErrorResponse(t, resp)
		t.Fatalf("PUT after quick re-enable status = %d (%s), want 409 while detection is pending", resp.StatusCode, body.Error)
	}
	if body := decodeErrorResponse(t, resp); body.Error != chapterDetectionPendingMessage {
		t.Fatalf("PUT error = %q, want %q", body.Error, chapterDetectionPendingMessage)
	}
	var owned bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM recording_chapter_ownership WHERE recording_id = $1)`, id).Scan(&owned); err != nil {
		t.Fatal(err)
	}
	if owned {
		t.Fatal("quick re-enable adopted the empty automatic chapter layer")
	}
}

func TestPutRecordingChapterEdits_AllowsEditWhenDeploymentHasNoCMDetection(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	// cm_detect.enabled=false のデプロイ。誰も検出ジョブを積まないので、終端に
	// 達しないことを理由に編集を封じない。
	srv := NewTestServer(t, pool, withChapters(pool, false))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "無効デプロイ", time.Now().Truncate(time.Second), "finished", 985
	})
	enableCMDetect(t, pool, id)

	resp := putChapters(t, chaptersURL(srv.URL, id), []ChapterSpan{{StartMs: 0, EndMs: 1001, Cut: true}})
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT status = %d, want 204", resp.StatusCode)
	}
}

// TestPutRecordingChapterEdits_WaitsForDetectionResultTransaction は、引き取りが
// 検出結果の commit と直列化されることを確かめる。
//
// 検出結果を書く tx は recordings の行をロックしてから結果を書く。PUT も同じ行を
// 先頭でロックするので、進行中の検出がある間は待ち、commit 後に結果を見て引き取る。
// **ロックを外すと PUT は待たずに「検出中」と判断して 409 を返す**（このテストが
// 落ちる形）。
func TestPutRecordingChapterEdits_WaitsForDetectionResultTransaction(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "直列化", time.Now().Truncate(time.Second), "finished", 986
	})
	enableCMDetect(t, pool, id)

	ctx := context.Background()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquiring connection: %v", err)
	}
	defer conn.Release()
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatalf("beginning detection tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// 検出 worker の結果 tx と同じ順序で書く。
	if _, err := tx.Exec(ctx, `SELECT id FROM recordings WHERE id = $1 FOR UPDATE`, id); err != nil {
		t.Fatalf("locking recording: %v", err)
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO recording_cm_detections (recording_id, cm_ranges) VALUES ($1, $2::text::int8multirange)`,
		id, "{[1000,2000)}"); err != nil {
		t.Fatalf("writing CM result: %v", err)
	}

	// クライアントは検出中（結果 tx が commit される前）の版を持っている。
	pendingVersion := getChapters(t, chaptersURL(srv.URL, id)).Version

	started := make(chan struct{})
	done := make(chan struct {
		status  int
		message string
		err     error
	}, 1)
	go func() {
		close(started)
		resp, err := doChapters(http.MethodPut, editsURL(chaptersURL(srv.URL, id)), ChapterEditsInput{
			Version: pendingVersion,
			Spans:   []ChapterSpan{{StartMs: 1001, EndMs: 2002, Label: strPtr("CM"), Cut: true}},
		})
		if err != nil {
			done <- struct {
				status  int
				message string
				err     error
			}{0, "", err}
			return
		}
		defer func() { _ = resp.Body.Close() }()
		var body ErrorResponse
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil && resp.StatusCode != http.StatusNoContent {
			done <- struct {
				status  int
				message string
				err     error
			}{resp.StatusCode, "", err}
			return
		}
		done <- struct {
			status  int
			message string
			err     error
		}{resp.StatusCode, body.Error, nil}
	}()
	<-started
	waitForRecordingLockWaiter(t, pool)

	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("committing detection result: %v", err)
	}

	select {
	case got := <-done:
		if got.err != nil {
			t.Fatalf("PUT: %v", got.err)
		}
		// 待った後は commit された結果を見る --- 検出中の版のままなので stale-version の 409。
		if got.status != http.StatusConflict || got.message != chapterStaleVersionMessage {
			t.Fatalf("PUT after the detection commit = status %d, message %q; want stale-version 409", got.status, got.message)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("PUT did not return after the detection result committed")
	}

	// 空の自動層で引き取られていない。検出結果がそのまま自動層として見える。
	got := getChapters(t, chaptersURL(srv.URL, id))
	if got.Source != Auto || got.DetectionPending || len(got.Spans) != 1 || got.Spans[0].StartMs != 1001 {
		t.Fatalf("chapters = %+v, want the detected automatic layer", got)
	}
}

func waitForRecordingLockWaiter(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := context.Background()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		var n int
		if err := pool.QueryRow(ctx, `
			SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database()
			  AND wait_event_type = 'Lock'
			  AND pid <> pg_backend_pid()
			  AND query LIKE '%FROM recordings%'
			  AND query LIKE '%FOR UPDATE%'`).Scan(&n); err != nil {
			t.Fatalf("polling for a recording row lock waiter: %v", err)
		}
		if n > 0 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("chapter PUT did not wait for the detection transaction's recording row lock")
}

// TestPutRecordingChapterEdits_RejectsVersionFromBeforeDetectionCommit は、検出中に
// GET した空の層を基にした下書きが、検出 commit 後には引き取れないことを確かめる。
// 版の比較を外すと、検出が commit された後の PUT が 204 になり、検出された CM を
// 空の層で消す（このテストが落ちる形）。
func TestPutRecordingChapterEdits_RejectsVersionFromBeforeDetectionCommit(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "古い版", time.Now().Truncate(time.Second), "finished", 990
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)
	url := chaptersURL(srv.URL, id)

	pending := getChapters(t, url)
	if !pending.DetectionPending || len(pending.Spans) != 0 {
		t.Fatalf("GET while detecting = %+v, want detectionPending with no spans", pending)
	}
	draft := []ChapterSpan{{StartMs: 0, EndMs: 1001, Label: strPtr("OP"), Cut: false}}
	if resp := putChaptersWithVersion(t, url, pending.Version, draft); resp.StatusCode != http.StatusConflict {
		t.Fatalf("PUT while detecting status = %d, want 409", resp.StatusCode)
	}

	saveCMDetectionForTest(t, context.Background(), pool, id, chapters.Range{StartMs: 1000, EndMs: 2000})

	resp := putChaptersWithVersion(t, url, pending.Version, draft)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("PUT with the pre-detection version status = %d, want 409", resp.StatusCode)
	}
	var body ErrorResponse
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decoding 409 body: %v", err)
	}
	if body.Error != chapterStaleVersionMessage {
		t.Fatalf("409 message = %q, want the stale-version message", body.Error)
	}
	if got := getChapters(t, url); got.Source != Auto || len(got.Spans) != 1 {
		t.Fatalf("chapters = %+v, want the detected automatic layer untouched", got)
	}

	// 再取得した版なら通る。
	if resp := putChapters(t, url, draft); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT with the fresh version status = %d, want 204", resp.StatusCode)
	}
}

// TestPutRecordingChapterEdits_OwnedRecordingIgnoresRedetection は、所有後は再検出中
// （検出結果が消えて cm_detect が真の状態）でも PUT が通ることを確かめる。所有済みは
// 自動層を読まないので検出状態は無関係。`!Owned` を条件から外すと 409 になる。
// ただし版の比較は所有済みでも効く。
func TestPutRecordingChapterEdits_OwnedRecordingIgnoresRedetection(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "再検出中の所有", time.Now().Truncate(time.Second), "finished", 991
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)
	saveCMDetectionForTest(t, context.Background(), pool, id, chapters.Range{StartMs: 1000, EndMs: 2000})
	url := chaptersURL(srv.URL, id)

	if resp := putChapters(t, url, []ChapterSpan{{StartMs: 5005, EndMs: 6006, Cut: true}}); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("first PUT status = %d, want 204", resp.StatusCode)
	}
	// 再検出の開始 = 結果行が消えて検出が未終端に戻る。
	if _, err := pool.Exec(context.Background(), `DELETE FROM recording_cm_detections WHERE recording_id = $1`, id); err != nil {
		t.Fatalf("clearing detection: %v", err)
	}
	got := getChapters(t, url)
	if got.Source != User || got.DetectionPending {
		t.Fatalf("GET = %+v, want source=user and no pending", got)
	}
	if resp := putChapters(t, url, []ChapterSpan{{StartMs: 7007, EndMs: 8008, Cut: true}}); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT on owned recording during re-detection status = %d, want 204", resp.StatusCode)
	}

	// 自動に戻して再取得するまで、古い版では通らない（版比較は所有済みでも効く）。
	stale := got.Version
	if resp, err := doChapters(http.MethodDelete, editsURL(url), nil); err != nil || resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE: err=%v", err)
	}
	if resp := putChaptersWithVersion(t, url, stale, []ChapterSpan{{StartMs: 1001, EndMs: 2002, Cut: true}}); resp.StatusCode != http.StatusConflict {
		t.Fatalf("PUT with a version from before the reset status = %d, want 409", resp.StatusCode)
	}
}

// TestChapterEdits_RejectTrashedRecording はごみ箱の録画が編集できないことを確かめる。
func TestChapterEdits_RejectTrashedRecording(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, false))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "ごみ箱", time.Now().Truncate(time.Second), "finished", 992
	})
	url := chaptersURL(srv.URL, id)
	version := getChapters(t, url).Version
	if _, err := pool.Exec(context.Background(), `UPDATE recordings SET deleted_at = now() WHERE id = $1`, id); err != nil {
		t.Fatalf("trashing: %v", err)
	}

	if resp := putChaptersWithVersion(t, url, version, []ChapterSpan{{StartMs: 0, EndMs: 1001, Cut: true}}); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("PUT on trashed recording status = %d, want 404", resp.StatusCode)
	}
	del, err := doChapters(http.MethodDelete, editsURL(url), nil)
	if err != nil {
		t.Fatalf("DELETE: %v", err)
	}
	defer func() { _ = del.Body.Close() }()
	if del.StatusCode != http.StatusNotFound {
		t.Fatalf("DELETE on trashed recording status = %d, want 404", del.StatusCode)
	}
}

func TestDeleteRecordingChapterEdits_ReturnsToAutoLayer(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, true))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "自動に戻す", time.Now().Truncate(time.Second), "finished", 987
	})
	enableCMDetect(t, pool, id)
	presentOriginalForTest(t, pool, id)
	saveCMDetectionForTest(t, context.Background(), pool, id, chapters.Range{StartMs: 1000, EndMs: 2000})

	resp := putChapters(t, chaptersURL(srv.URL, id), []ChapterSpan{{StartMs: 5000, EndMs: 6006, Cut: true}})
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT status = %d, want 204", resp.StatusCode)
	}

	del, err := doChapters(http.MethodDelete, editsURL(chaptersURL(srv.URL, id)), nil)
	if err != nil {
		t.Fatalf("DELETE: %v", err)
	}
	defer func() { _ = del.Body.Close() }()
	if del.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE status = %d, want 204", del.StatusCode)
	}

	got := getChapters(t, chaptersURL(srv.URL, id))
	if got.Source != Auto {
		t.Fatalf("source = %q, want auto", got.Source)
	}
	if len(got.Spans) != 1 || got.Spans[0].StartMs != 1001 || got.Spans[0].EndMs != 2002 {
		t.Fatalf("spans = %+v, want the automatic layer", got.Spans)
	}

	// 冪等（既に所有していなくても 204）。
	again, err := doChapters(http.MethodDelete, editsURL(chaptersURL(srv.URL, id)), nil)
	if err != nil {
		t.Fatalf("DELETE again: %v", err)
	}
	defer func() { _ = again.Body.Close() }()
	if again.StatusCode != http.StatusNoContent {
		t.Fatalf("second DELETE status = %d, want 204", again.StatusCode)
	}
}

func TestPutRecordingChapterEdits_RejectsInvalidSpans(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, false))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "不正な区間", time.Now().Truncate(time.Second), "finished", 988
	})
	url := chaptersURL(srv.URL, id)

	cases := []struct {
		name  string
		spans []ChapterSpan
	}{
		{"empty span", []ChapterSpan{{StartMs: 2002, EndMs: 2002, Cut: true}}},
		{"overlap", []ChapterSpan{
			{StartMs: 0, EndMs: 2002, Cut: true},
			{StartMs: 1001, EndMs: 3003, Cut: true},
		}},
		{"neither label nor cut", []ChapterSpan{{StartMs: 0, EndMs: 2002}}},
	}
	for _, c := range cases {
		resp := putChapters(t, url, c.spans)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("PUT %s status = %d, want 400", c.name, resp.StatusCode)
		}
	}

	// 空のタイムラインは有効な主張（CM もチャプターも無い）。
	resp := putChapters(t, url, []ChapterSpan{})
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT empty timeline status = %d, want 204", resp.StatusCode)
	}
}

// TestPutRecordingChapterEdits_OwnedVersionChangesWithEachEdit は、所有済みの録画で
// 同じ版による 2 回目の PUT が弾かれることを確かめる（2 タブの後勝ちで前の編集が
// 黙って消えない）。版のハッシュから spans を外すと 2 回目も 204 になり落ちる。
func TestPutRecordingChapterEdits_OwnedVersionChangesWithEachEdit(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, withChapters(pool, false))

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "2タブ", time.Now().Truncate(time.Second), "finished", 993
	})
	url := chaptersURL(srv.URL, id)
	if resp := putChapters(t, url, []ChapterSpan{{StartMs: 1001, EndMs: 2002, Cut: true}}); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("adopting PUT status = %d, want 204", resp.StatusCode)
	}

	v := getChapters(t, url).Version
	if resp := putChaptersWithVersion(t, url, v, []ChapterSpan{{StartMs: 3003, EndMs: 4004, Cut: true}}); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("PUT with the current version status = %d, want 204", resp.StatusCode)
	}
	if resp := putChaptersWithVersion(t, url, v, []ChapterSpan{{StartMs: 5005, EndMs: 6006, Cut: true}}); resp.StatusCode != http.StatusConflict {
		t.Fatalf("second PUT with the same version status = %d, want 409", resp.StatusCode)
	}
	if got := getChapters(t, url); len(got.Spans) != 1 || got.Spans[0].StartMs != 3003 {
		t.Fatalf("spans = %+v, want the first editor's spans kept", got.Spans)
	}
}
