package api

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/testutil"
)

// seedRecordSync は mirakc record の観測を 1 行入れる。status は mirakc の
// recordingStatus 生値（CHECK 無し）。ingest 状態の導出で「取り込み待ち
// （pending）」と「取り込みが来ない（unknown）」を分ける材料。
func seedRecordSync(t *testing.T, pool *pgxpool.Pool, recordingID int64, recordID, status string, contentLength *int64) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO record_sync (site, record_id, recording_id, program_id, status, content_length)
		 VALUES ('default', $1, $2, 1, $3, $4)`,
		recordID, recordingID, status, contentLength); err != nil {
		t.Fatalf("seeding record_sync: %v", err)
	}
}

// seedIngestProgress は転送中の進捗行を 1 行入れる（IngestWorker が書くもの）。
func seedIngestProgress(t *testing.T, pool *pgxpool.Pool, recordingID, written int64, expected *int64, observedAt time.Time) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO recording_ingest_progress (recording_id, written_bytes, expected_bytes, temp_rel_path, temp_generation, temp_store, observed_at)
		 VALUES ($1, $2, $3, 'sites/default/.rokuban-ingest-api-fixture', 1, 'test-store', $4)`,
		recordingID, written, expected, observedAt); err != nil {
		t.Fatalf("seeding recording_ingest_progress: %v", err)
	}
}

// TestListRecordingsIngestState は GET /api/recordings が原本の取り込み状態を
// 4 つに分けて返すことを固定する（issue #212）。
//
// 特に **committed かつ sizeBytes 無し**（取り込んだ後に原本を削除した）と
// **pending / transferring**（まだ取り込めていない）が別物として出ることが
// 主題 --- 両者は以前どちらも「sizeBytes の省略」でしか表せず、UI が
// 未 ingest の録画に「削除済み」と読める表示を出していた（issue #211）。
func TestListRecordingsIngestState(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool)

	base := time.Now().Truncate(time.Second)

	// (1) 原本が active = 取り込み済みで原本もある
	committed := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "取り込み済み", base.Add(-time.Hour), "finished", 1
	})
	seedIngested(t, pool, committed, 4096, nil)

	// (2) 原本行はあるがコピーの state='deleted' = 取り込み後に消した
	deletedOriginal := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "原本削除済み", base.Add(-2*time.Hour), "finished", 2
	})
	assetID := seedIngested(t, pool, deletedOriginal, 8192, nil)
	dbtest.SetMediaAssetState(t, pool, assetID, "deleted")

	// (3) 転送中（進捗行あり）
	expected := int64(1000)
	observed := base.Add(-30 * time.Second)
	transferring := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "転送中", base.Add(-3*time.Hour), "finished", 3
	})
	seedRecordSync(t, pool, transferring, "rec-transferring", "finished", &expected)
	seedIngestProgress(t, pool, transferring, 250, &expected, observed)

	// (4) 取り込み待ち（record の観測だけがある）
	pending := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "取り込み待ち", base.Add(-4*time.Hour), "finished", 4
	})
	seedRecordSync(t, pool, pending, "rec-pending", "finished", &expected)

	// (5) record の観測すら無い
	unknown := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "観測なし", base.Add(-5*time.Hour), "finished", 5
	})

	got := GetJSON[[]Recording](t, srv.URL+"/api/recordings")
	byID := map[int64]Recording{}
	for _, r := range got {
		byID[r.Id] = r
	}
	if len(byID) != 5 {
		t.Fatalf("recordings = %d, want 5", len(byID))
	}

	for _, tc := range []struct {
		name      string
		id        int64
		wantState IngestProgressState
		wantSize  bool
	}{
		{"原本 active", committed, "committed", true},
		{"原本 deleted", deletedOriginal, "committed", false},
		{"転送中", transferring, "transferring", false},
		{"取り込み待ち", pending, "pending", false},
		{"観測なし", unknown, "unknown", false},
	} {
		rec := byID[tc.id]
		if rec.Ingest == nil {
			t.Fatalf("%s: ingest is nil (want state %q)", tc.name, tc.wantState)
		}
		if rec.Ingest.State != tc.wantState {
			t.Errorf("%s: ingest.state = %q, want %q", tc.name, rec.Ingest.State, tc.wantState)
		}
		if (rec.SizeBytes != nil) != tc.wantSize {
			t.Errorf("%s: sizeBytes present = %v, want %v", tc.name, rec.SizeBytes != nil, tc.wantSize)
		}
	}

	// 転送中の録画は進捗のバイト数を持つ。**sizeBytes には混ぜない**
	// （コミット = DB 行。不変条件 3）--- 上のループで sizeBytes が nil で
	// あることを既に固定しているので、ここは writtenBytes 側を見る。
	tr := byID[transferring]
	if tr.Ingest.WrittenBytes == nil || *tr.Ingest.WrittenBytes != 250 {
		t.Errorf("transferring writtenBytes = %v, want 250", tr.Ingest.WrittenBytes)
	}
	if tr.Ingest.ExpectedBytes == nil || *tr.Ingest.ExpectedBytes != 1000 {
		t.Errorf("transferring expectedBytes = %v, want 1000", tr.Ingest.ExpectedBytes)
	}
	if tr.Ingest.ObservedAt == nil || !tr.Ingest.ObservedAt.Equal(observed) {
		t.Errorf("transferring observedAt = %v, want %v", tr.Ingest.ObservedAt, observed)
	}

	// pending / committed には進捗のバイト数を付けない（無い数をでっち上げない）。
	if byID[pending].Ingest.WrittenBytes != nil {
		t.Errorf("pending writtenBytes = %v, want nil", byID[pending].Ingest.WrittenBytes)
	}
	if byID[committed].Ingest.WrittenBytes != nil {
		t.Errorf("committed writtenBytes = %v, want nil", byID[committed].Ingest.WrittenBytes)
	}

	// 単体 GET は一覧要素と同形（openapi.yaml の getRecording）。射影が
	// 一覧側にしか足されていない drift をここで捕まえる。
	single := GetJSON[Recording](t, srv.URL+"/api/recordings/"+itoa(transferring))
	if single.Ingest == nil || single.Ingest.State != "transferring" {
		t.Fatalf("single ingest = %+v, want state transferring", single.Ingest)
	}
	if single.Ingest.WrittenBytes == nil || *single.Ingest.WrittenBytes != 250 {
		t.Errorf("single writtenBytes = %v, want 250", single.Ingest.WrittenBytes)
	}
}

// TestListRecordingsIngestNoJobComing は、ingest ジョブが投入されない録画
// （mirakc の record が failed / canceled）が **「取り込み待ち」を名乗らない**
// ことを固定する（PR #323 レビュー）。
//
// **録画中はこの集合から外れた。** watcher は `recording` を観測した時点で
// ingest を投入し、worker が追従する。録画中に進捗行がまだ無いのは「これから
// 来る」が真である期間なので、pending を名乗ってよい。
//
// record_sync 行は failed / canceled でも作られ、Rokuban はこの行を消さない
// （本番に DELETE FROM record_sync の経路は無い）。行の存在だけを pending の
// 根拠にすると、来ない未来を UI が永久に断定し続け、進捗ポーリングも止まらない
// --- issue #211 が潰したのと同じ形の誤りになる。
func TestListRecordingsIngestNoJobComing(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool)

	base := time.Now().Truncate(time.Second)

	// recordings.status と record_sync.status の対応は
	// store.NormalizeRecordingStatus のとおり（既知の値はそのまま）。
	failed := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "失敗した録画", base.Add(-time.Hour), "failed", 1
	})
	seedRecordSync(t, pool, failed, "rec-failed", "failed", nil)

	canceled := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "中止した録画", base.Add(-2*time.Hour), "canceled", 2
	})
	seedRecordSync(t, pool, canceled, "rec-canceled", "canceled", nil)

	recording := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "録画中", base.Add(-30*time.Minute), "recording", 3
	})
	seedRecordSync(t, pool, recording, "rec-recording", "recording", nil)

	// 取り消した録画に進捗行が残っているケース。worker は cancel / fail を
	// 観測したとき進捗行を消してからジョブを終端するが、その DELETE は失敗しても
	// ログだけで続行するので行が残りうる。残骸を transferring と読むと、二度と
	// 取り込まれない録画が恒久的に「取り込み中（停滞）」を名乗る。
	leftover := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "取り消し後に進捗行が残った録画", base.Add(-4*time.Hour), "canceled", 5
	})
	seedRecordSync(t, pool, leftover, "rec-canceled-leftover", "canceled", nil)
	seedIngestProgress(t, pool, leftover, 1024, nil, time.Now())

	// 対照群: 同じ形（原本も進捗も無い）でも record が finished なら pending。
	// これが無いと「常に unknown を返す」実装でもこのテストが通ってしまう。
	waiting := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "取り込み待ち", base.Add(-3*time.Hour), "finished", 4
	})
	seedRecordSync(t, pool, waiting, "rec-waiting", "finished", nil)

	got := GetJSON[[]Recording](t, srv.URL+"/api/recordings")
	byID := map[int64]Recording{}
	for _, r := range got {
		byID[r.Id] = r
	}

	for _, tc := range []struct {
		name      string
		id        int64
		wantState IngestProgressState
	}{
		{"failed", failed, "unknown"},
		{"canceled", canceled, "unknown"},
		{"録画中（進捗行がまだ無い）", recording, "pending"},
		{"取り消し後に進捗行が残った録画", leftover, "unknown"},
		{"finished（対照群）", waiting, "pending"},
	} {
		rec, ok := byID[tc.id]
		if !ok {
			t.Fatalf("%s: recording %d missing from list", tc.name, tc.id)
		}
		if rec.Ingest == nil {
			t.Fatalf("%s: ingest is nil (want state %q)", tc.name, tc.wantState)
		}
		if rec.Ingest.State != tc.wantState {
			t.Errorf("%s: ingest.state = %q, want %q", tc.name, rec.Ingest.State, tc.wantState)
		}
	}
}

// TestListRecordingsIngestExpectedBytesOmitted は mirakc が record の length を
// 返さない構成（record_sync.content_length が NULL）で、分母をでっち上げずに
// 省略することを固定する。
func TestListRecordingsIngestExpectedBytesOmitted(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool)

	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "分母なし転送中", time.Now().Truncate(time.Second), "finished", 1
	})
	seedRecordSync(t, pool, id, "rec-1", "finished", nil)
	seedIngestProgress(t, pool, id, 512, nil, time.Now())

	got := GetJSON[[]Recording](t, srv.URL+"/api/recordings")
	if len(got) != 1 {
		t.Fatalf("recordings = %d, want 1", len(got))
	}
	if got[0].Ingest == nil || got[0].Ingest.State != "transferring" {
		t.Fatalf("ingest = %+v, want state transferring", got[0].Ingest)
	}
	if got[0].Ingest.WrittenBytes == nil || *got[0].Ingest.WrittenBytes != 512 {
		t.Errorf("writtenBytes = %v, want 512", got[0].Ingest.WrittenBytes)
	}
	if got[0].Ingest.ExpectedBytes != nil {
		t.Errorf("expectedBytes = %v, want nil", got[0].Ingest.ExpectedBytes)
	}
}

// TestIngestProgressFromFields は導出の優先順位を DB なしで固定する。
//
// 特に 2 点を固定する:
//
//   - 「原本行があるなら進捗行より原本を優先する」 --- 取り残された進捗行が
//     コミット済みの録画に「取り込み中」を名乗らせないこと（真実は media_assets
//     側。不変条件 5）
//   - 「取り消し・失敗した record なら進捗行より異常終了を優先する」 --- worker の
//     進捗行 DELETE が失敗しても、二度と取り込まれない録画が「取り込み中」を
//     名乗らないこと
func TestIngestProgressFromFields(t *testing.T) {
	t.Parallel()
	written := int64(42)
	committedSize := int64(1234)
	observed := time.Unix(1700000000, 0).UTC()

	for _, tc := range []struct {
		name      string
		fields    store.RecordingQueryRow
		wantState IngestProgressState
	}{
		{
			name:      "原本行がある",
			fields:    store.RecordingQueryRow{RecordingIngest: &store.RecordingIngest{CommittedOriginalSizeBytes: &committedSize, HasIngestableRecord: true}},
			wantState: "committed",
		},
		{
			name: "原本行と進捗行が同時にある（取り残された進捗行）",
			fields: store.RecordingQueryRow{RecordingIngest: &store.RecordingIngest{
				CommittedOriginalSizeBytes: &committedSize,
				IngestWrittenBytes:         &written,
				IngestObservedAt:           &observed,
			}},
			wantState: "committed",
		},
		{
			name: "進捗行だけ",
			fields: store.RecordingQueryRow{RecordingIngest: &store.RecordingIngest{
				HasIngestableRecord: true,
				IngestWrittenBytes:  &written,
				IngestObservedAt:    &observed,
			}},
			wantState: "transferring",
		},
		{
			// 取り消し・失敗した record の進捗行は残骸である。worker は進捗行を
			// 消してから終端するが、その DELETE は失敗してもログだけで続行する
			// ので行が残りうる。残骸を transferring と読むと、二度と取り込まれない
			// 録画が恒久的に「取り込み中（停滞）」を名乗る。
			name: "取り消した record に進捗行が残っている",
			fields: store.RecordingQueryRow{RecordingIngest: &store.RecordingIngest{
				HasAbnormallyEndedRecord: true,
				IngestWrittenBytes:       &written,
				IngestObservedAt:         &observed,
			}},
			wantState: "unknown",
		},
		{
			name: "failed の record に進捗行が残っている",
			fields: store.RecordingQueryRow{RecordingIngest: &store.RecordingIngest{
				HasAbnormallyEndedRecord: true,
				IngestWrittenBytes:       &written,
				IngestObservedAt:         &observed,
			}},
			wantState: "unknown",
		},
		{
			// 原本行があるならそちらが優先する（コミット済みの録画を取り消した
			// 場合に「取り込み済み」を失わない）。
			name: "取り消した record でも原本行があれば committed",
			fields: store.RecordingQueryRow{RecordingIngest: &store.RecordingIngest{
				CommittedOriginalSizeBytes: &committedSize,
				HasAbnormallyEndedRecord:   true,
				IngestWrittenBytes:         &written,
				IngestObservedAt:           &observed,
			}},
			wantState: "committed",
		},
		{
			name:      "ingest が来るはずの record 観測だけ",
			fields:    store.RecordingQueryRow{RecordingIngest: &store.RecordingIngest{HasIngestableRecord: true}},
			wantState: "pending",
		},
		{
			name:      "何も無い",
			fields:    store.RecordingQueryRow{RecordingIngest: &store.RecordingIngest{}},
			wantState: "unknown",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := ingestProgressFromFields(tc.fields)
			if got.State != tc.wantState {
				t.Errorf("state = %q, want %q", got.State, tc.wantState)
			}
			if tc.wantState != "transferring" && got.WrittenBytes != nil {
				t.Errorf("writtenBytes = %v, want nil for state %q", got.WrittenBytes, got.State)
			}
			// 取り込んだ原本の大きさは committed のときだけ付き、原本の行の大きさをそのまま返す。
			if tc.wantState == "committed" {
				if got.CommittedSizeBytes == nil || *got.CommittedSizeBytes != committedSize {
					t.Errorf("committedSizeBytes = %v, want %d", got.CommittedSizeBytes, committedSize)
				}
			} else if got.CommittedSizeBytes != nil {
				t.Errorf("committedSizeBytes = %d, want nil for state %q", *got.CommittedSizeBytes, got.State)
			}
		})
	}
}
