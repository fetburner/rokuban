package ingest

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/inspection"
	jobqfaketest "github.com/fetburner/rokuban/internal/jobq/jobqfake/testutil"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/mirakc/mirakctest"
	"github.com/fetburner/rokuban/internal/originalformat"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
	"github.com/fetburner/rokuban/internal/tsscan"
)

// テスト専用の第二形式（#2609）。可変長フレームを並べただけの形式で、MMT/TLV の
// プロトコルは模さない。188 バイトのパケットも PID も CC も持たない。
//
//	先頭: framedMagic（4 バイト）
//	フレーム: 長さ（2 バイト、ビッグエンディアン、1 以上）+ その長さのペイロード
//
// ペイロードと長さに 0x47（TS の同期バイト）を含めない。TS の inspector は
// バイト列を嗅ぎ分けずに同期バイトで再同期するので、0x47 があると TS の
// パケットを数えてしまい、拒否の検査にならない。
const (
	framedMagic         = "RKF1"
	framedInspectorName = "test-framed"
	framedFormat        = originalformat.Format("test-framed")
)

// makeFramedOriginal は frames 個のフレームを持つテスト専用の原本を作る。
// フレーム長は 1〜997 バイトで変わり、全体の長さは 188 の倍数にしない。
func makeFramedOriginal(t *testing.T, frames int) (data []byte, boundaries []int) {
	t.Helper()
	data = append(data, framedMagic...)
	for i := range frames {
		boundaries = append(boundaries, len(data))
		n := (i*131)%997 + 1
		if byte(n>>8) == 0x47 || byte(n) == 0x47 {
			n++
		}
		data = binary.BigEndian.AppendUint16(data, uint16(n))
		for j := range n {
			b := byte((i*31 + j*7 + 3) % 251)
			if b == 0x47 {
				b = 0x48
			}
			data = append(data, b)
		}
	}
	boundaries = append(boundaries, len(data))
	if len(data)%188 == 0 {
		t.Fatalf("framed original is %d bytes, want a length that is not a multiple of 188", len(data))
	}
	if bytes.IndexByte(data, 0x47) >= 0 {
		t.Fatal("framed original contains the TS sync byte 0x47")
	}
	return data, boundaries
}

type framedDetails struct {
	Frames int
}

// framedInspector はテスト専用の第二形式の inspector である。先頭と全フレームの
// 長さが末尾まで整合するときだけ詳細を返し、それ以外は ErrUnsupportedOriginal
// を返す（inspection.Inspector の契約）。
type framedInspector struct{}

var _ inspection.Inspector[framedDetails] = framedInspector{}

func (framedInspector) Name() string { return framedInspectorName }

func (framedInspector) Inspect(_ context.Context, r io.Reader) (framedDetails, error) {
	data, err := io.ReadAll(r)
	if err != nil {
		return framedDetails{}, fmt.Errorf("reading original: %w", err)
	}
	if !bytes.HasPrefix(data, []byte(framedMagic)) {
		return framedDetails{}, fmt.Errorf("%w: missing framed magic", inspection.ErrUnsupportedOriginal)
	}
	var details framedDetails
	for rest := data[len(framedMagic):]; len(rest) > 0; details.Frames++ {
		if len(rest) < 2 {
			return framedDetails{}, fmt.Errorf("%w: truncated frame header", inspection.ErrUnsupportedOriginal)
		}
		n := int(binary.BigEndian.Uint16(rest))
		if n == 0 || len(rest) < 2+n {
			return framedDetails{}, fmt.Errorf("%w: truncated frame", inspection.ErrUnsupportedOriginal)
		}
		rest = rest[2+n:]
	}
	if details.Frames == 0 {
		return framedDetails{}, fmt.Errorf("%w: no frame", inspection.ErrUnsupportedOriginal)
	}
	return details, nil
}

// framedCommitter はテスト専用の第二形式の完了を書く。
//
// 形式に依らない完了だけを書く書き込み口が store に無いので、TS の書き込み口に
// inspector キーを渡し、TS の詳細行を空で書く。第二形式を本番で足すときは、
// その形式の詳細行と完了を 1 tx で書く書き込み口を store に足す
// （docs/recording/delegation.md「第二形式の実測」）。
type framedCommitter struct {
	media store.TSInspection
	got   *framedDetails
}

var _ inspection.Committer[framedDetails] = framedCommitter{}

func (c framedCommitter) CommitInspection(ctx context.Context, source store.InspectionSource, readSizeBytes int64, details framedDetails) (bool, error) {
	*c.got = details
	return c.media.CommitTSInspection(ctx, source, framedInspectorName, readSizeBytes, store.TSDetails{})
}

func TestFramedInspectorAcceptsOnlyWholeFramedOriginals(t *testing.T) {
	t.Parallel()
	data, boundaries := makeFramedOriginal(t, 40)
	got, err := framedInspector{}.Inspect(context.Background(), bytes.NewReader(data))
	if err != nil || got.Frames != 40 {
		t.Fatalf("Inspect(framed) = %+v, %v, want 40 frames", got, err)
	}
	for name, input := range map[string][]byte{
		"TS packets":      makeTSData(10),
		"truncated frame": data[:boundaries[len(boundaries)-2]+3],
		"magic only":      []byte(framedMagic),
		"empty":           nil,
	} {
		if _, err := (framedInspector{}).Inspect(context.Background(), bytes.NewReader(input)); !errors.Is(err, inspection.ErrUnsupportedOriginal) {
			t.Errorf("Inspect(%s) error = %v, want ErrUnsupportedOriginal", name, err)
		}
	}
}

// TestSecondFormatSlice_TransferInspectAndRetain は、テスト専用の第二形式の原本を
// 供給元から取り込み、検査と保全の条件まで通す縦切りである（#2609）。
//
// ingest が原本として受け入れるのは originalformat.Committed（TS）だけなので、
// 供給元は content.type に TS を名乗らせる。ingest は content.type 以外に
// バイト列を読まない（不変条件 6）ので、ここで確かめているのは「第二形式を
// 受け入れた後の転送・再開・コミット・検査・保全」である。第二形式の MIME を
// そのまま返したときの拒否は TestIngestWorker_RefusesUnsupportedOriginalFormatBeforeTransfer
// が固定する。
//
//nolint:funlen // One slice follows the same original from the supplier to the retention view.
func TestSecondFormatSlice_TransferInspectAndRetain(t *testing.T) {
	t.Parallel()
	data, boundaries := makeFramedOriginal(t, 300)
	// 接続断はフレームの途中、かつ 188 の倍数でない位置で起こす。
	cut := boundaries[len(boundaries)/2] + 5
	if cut%188 == 0 {
		cut++
	}
	expectedHash := sha256Hex(data)
	const contentPath = "test/second-format.bin"

	var resumedAt atomic.Int64
	resumedAt.Store(-1)
	var firstStream atomic.Bool
	var deletes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/stream"):
			offset := mirakctest.RangeOffset(r)
			if offset > 0 && offset < int64(len(data)) {
				resumedAt.CompareAndSwap(-1, offset)
			}
			if offset == 0 && firstStream.CompareAndSwap(false, true) {
				// Content-Length より短く書いて切る。クライアントには接続断に見える。
				w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(data[:cut])
				return
			}
			mirakctest.WriteRecordStream(w, r, data)
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/stream"):
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/records/"):
			record := mirakc.Record{
				Recording: mirakc.RecordInfo{Status: "finished", Options: mirakc.Options{ContentPath: strPtr(contentPath)}},
				Content:   mirakc.ContentInfo{Path: "/recording/" + contentPath, Type: originalformat.ContentTypeTS, Sha256: &expectedHash},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(record)
		case r.Method == http.MethodDelete:
			deletes.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(mirakc.RecordRemovalResult{RecordRemoved: true, ContentRemoved: true})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}
	recordingID := dbtest.Recording(t, pool)
	const recordID = "rec-second-format"
	insertTestRecordSync(t, pool, recordingID, recordID)
	mediaDir := t.TempDir()
	media := pgstoretest.Media(pool)
	worker := &IngestWorker{
		Publisher:     media,
		MirakcClients: singleSiteClients("", mirakc.NewClient(srv.URL, nil)),
		Config:        Config{StallTimeout: 5 * time.Second},
		Stores: Stores{
			RecordTarget: pgstoretest.Recordings(pool),
			Precheck:     media,
		},
		Mount:            storemarker.MountedStore{Name: "", Root: mediaDir},
		CMDetectionStore: pgstoretest.Analysis(pool),
	}

	// 1. 転送・再開・コミット: 原本はバイト単位で保たれる。
	testutil.RequireNoError(t, jobqfaketest.RunWorkerOnce(context.Background(), worker, jobs.IngestJobArgs{Site: "default", RecordID: recordID}), "IngestWorker.Work")
	if got := resumedAt.Load(); got != int64(cut) {
		t.Errorf("Range resume offset = %d, want %d (the cut inside a frame)", got, cut)
	}
	committed, err := os.ReadFile(filepath.Join(mediaDir, filepath.FromSlash(ingestTestCommittedRelPath(t, pool, recordingID))))
	testutil.RequireNoError(t, err, "reading committed original")
	if !bytes.Equal(committed, data) {
		t.Fatalf("committed original differs from the supplier's bytes (%d bytes, want %d)", len(committed), len(data))
	}
	assertOriginalAssetSHA256(t, pool, recordingID, data)
	if got := deletes.Load(); got != 1 {
		t.Errorf("DeleteRecord calls = %d, want 1 after commit", got)
	}
	assetID := originalAssetID(t, pool, recordingID)
	assertInspectionState(t, pool, assetID, "after commit", "", false)

	// 2. TS の inspector は第二形式を読めない。完了を書かず、原本は検査待ちのまま残り、
	// 保全の条件（現在の検査の完了）を満たさない。
	tsWorker := &inspection.ScanWorker[tsscan.Details]{
		Catalog:   media,
		Inspector: tsscan.Inspector{},
		Committer: tsscan.Committer{Media: media},
		MediaDir:  mediaDir,
	}
	if err := jobqfaketest.RunWorkerOnce(context.Background(), tsWorker, inspection.ScanArgs{RecordingID: recordingID}); !errors.Is(err, inspection.ErrUnsupportedOriginal) {
		t.Fatalf("TS ScanWorker.Work error = %v, want ErrUnsupportedOriginal", err)
	}
	assertInspectionState(t, pool, assetID, "after TS inspector refused", "", false)
	if _, err := media.GetActiveOriginalForInspection(context.Background(), recordingID); err != nil {
		t.Fatalf("GetActiveOriginalForInspection after TS refusal error = %v, want the original to stay a candidate", err)
	}

	// 3. 第二形式の inspector が完了を書く。共有の完了だけで保全の条件を満たし、
	// TS の詳細（drop_stats・drop_positions・TS の計測記録）は付かない。
	var details framedDetails
	framedWorker := &inspection.ScanWorker[framedDetails]{
		Catalog:   media,
		Inspector: framedInspector{},
		Committer: framedCommitter{media: media, got: &details},
		MediaDir:  mediaDir,
	}
	testutil.RequireNoError(t, jobqfaketest.RunWorkerOnce(context.Background(), framedWorker, inspection.ScanArgs{RecordingID: recordingID}), "framed ScanWorker.Work")
	if details.Frames != 300 {
		t.Errorf("framed inspection frames = %d, want 300", details.Frames)
	}
	assertInspectionState(t, pool, assetID, "after framed inspector", framedInspectorName, true)
	if _, err := media.GetActiveOriginalForInspection(context.Background(), recordingID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetActiveOriginalForInspection after completion error = %v, want ErrNotFound", err)
	}
	stats, positions := readTSScanRows(t, pool, assetID)
	if len(stats) != 0 || len(positions) != 0 {
		t.Errorf("TS detail rows for the framed original = stats:%d positions:%d, want none", len(stats), len(positions))
	}

	// 4. 形式ごとの選択: 第二形式は TS の再生・CM 検出・MIME に渡らない。
	if framedFormat.Valid() {
		t.Errorf("%q.Valid() = true, want false until the format is accepted", framedFormat)
	}
	if got := framedFormat.Playback(); got != originalformat.PlaybackNone {
		t.Errorf("%q.Playback() = %q, want PlaybackNone", framedFormat, got)
	}
	if got := framedFormat.CMDetectInput(); got != originalformat.CMDetectInputNone {
		t.Errorf("%q.CMDetectInput() = %q, want CMDetectInputNone", framedFormat, got)
	}
	if got := framedFormat.ContentType(); got == originalformat.ContentTypeTS {
		t.Errorf("%q.ContentType() = %q, want not the TS MIME", framedFormat, got)
	}
}

func originalAssetID(t *testing.T, pool *pgxpool.Pool, recordingID int64) int64 {
	t.Helper()
	var id int64
	testutil.RequireNoError(t, pool.QueryRow(context.Background(),
		`SELECT id FROM media_assets WHERE recording_id = $1 AND kind = 'original'`, recordingID,
	).Scan(&id), "querying original media asset")
	return id
}

// assertInspectionState は完了の行の inspector と、保全の条件が読む view
// （current_inspected_originals）・TS の計測が読む view（current_ts_scanned_originals）を確かめる。
// wantInspector が空なら完了の行が無いことを求める。
func assertInspectionState(t *testing.T, pool *pgxpool.Pool, assetID int64, label, wantInspector string, wantCurrent bool) {
	t.Helper()
	ctx := context.Background()
	var inspector string
	err := pool.QueryRow(ctx, `SELECT inspector FROM media_asset_inspections WHERE media_asset_id = $1`, assetID).Scan(&inspector)
	switch {
	case wantInspector == "" && err == nil:
		t.Errorf("%s: completion inspector = %q, want no completion", label, inspector)
	case wantInspector != "" && err != nil:
		t.Errorf("%s: reading completion: %v", label, err)
	case wantInspector != "" && inspector != wantInspector:
		t.Errorf("%s: completion inspector = %q, want %q", label, inspector, wantInspector)
	}
	var current, tsCurrent bool
	testutil.RequireNoError(t, pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM current_inspected_originals WHERE media_asset_id = $1),
		        EXISTS (SELECT 1 FROM current_ts_scanned_originals WHERE media_asset_id = $1)`, assetID,
	).Scan(&current, &tsCurrent), "reading inspection views")
	if current != wantCurrent {
		t.Errorf("%s: current_inspected_originals contains asset = %v, want %v", label, current, wantCurrent)
	}
	if tsCurrent {
		t.Errorf("%s: current_ts_scanned_originals contains the framed original, want never", label)
	}
}
