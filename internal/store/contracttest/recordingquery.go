package contracttest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

// RecordingQueryRecording は録画検索契約のケースに必要な録画状態を表す。
type RecordingQueryRecording struct {
	Title       string
	Description string
	Genres      []int16
	Site        string
	ChannelType string
	NetworkID   int32
	ServiceID   int32
	EventID     int32
	StartAt     time.Time
	Status      string
	Source      string
	RuleID      *int64
	Trashed     bool
	Purged      bool
	Superseded  bool
	Watched     bool
	WatchedAt   *time.Time
	Playable    bool
	// ExtraCopyStores は、Playable で作る原本に足す現行世代の active なコピーの置き場名。
	ExtraCopyStores []string
	// Thumbnail は、現行世代の active なコピーを持つサムネイルを足す。
	Thumbnail bool

	PlaybackPositionMs  *int64
	PlaybackUpdatedAt   *time.Time
	KeepOriginal        string
	EncodeProfiles      []string
	EncodeAttempts      []RecordingQueryEncodeAttempt
	IngestWrittenBytes  *int64
	IngestExpectedBytes *int64

	// CMRanges は CM 検出の区間（[start, end)、ミリ秒）。仕込みの順によらず、読み出しは startMs の昇順になる。
	CMRanges [][2]int64
	// ChapterSpans はチャプターの区間。1 つでもあれば録画はチャプターを所有する。
	ChapterSpans []RecordingQueryChapterSpan
	// EncodedAssets は active な encoded 版。KeepRanges が nil なら保持区間の無い版（カットでない）。
	EncodedAssets []RecordingQueryEncodedAsset
	// DropStats は原本のドロップの集計（PID 1 つ分）と、原本の現在の大きさに一致する計測記録。
	// Playable と一緒に使う。nil なら計測記録を作らない（未計測）。
	DropStats *RecordingQueryDropStats
}

// RecordingQueryDropStats は契約テストで仕込むドロップの集計。
type RecordingQueryDropStats struct {
	Packets   int64
	Drops     int64
	Errors    int64
	Scrambled int64
}

// RecordingQueryChapterSpan は契約テストで仕込むチャプターの区間。Label が空なら label は NULL になる。
type RecordingQueryChapterSpan struct {
	StartMs int64
	EndMs   int64
	Label   string
	Cut     bool
}

// RecordingQueryEncodedAsset は契約テストで仕込む encoded 版。KeepRanges は保持区間（[start, end)、ミリ秒）。
type RecordingQueryEncodedAsset struct {
	Profile    string
	SizeBytes  int64
	KeepRanges [][2]int64
}

// RecordingQueryEncodeAttempt は、Get の契約テストで仕込むエンコード試行の profile と state を表す。
type RecordingQueryEncodeAttempt struct {
	Profile string
	State   string
}

// NewQueryRecording は検索契約のケース用に永続化済み録画を作る。
type NewQueryRecording func(t *testing.T, options RecordingQueryRecording) int64

// RecordingQueryFixture は契約実装と、テスト状態を作るフックをまとめる。
type RecordingQueryFixture struct {
	Store        store.RecordingQuery
	NewRecording NewQueryRecording
	RuleID       int64
	OtherRuleID  int64
	// StoreWithoutName は置き場名を持たない API プロセスの読み取り。全置き場の active コピーを見る。
	StoreWithoutName store.RecordingQuery
	// ArrangeUntilEncoded は録画の原本のコピーを削除済みにし、別の置き場に encoded 版（profile "api-only"、5678 バイト）
	// だけを残す。NewRecording で Playable にした録画に対して使う。
	ArrangeUntilEncoded func(t *testing.T, recordingID int64)
}

// NewRecordingQueryStore は実在の契約実装とフィクスチャを作る。
type NewRecordingQueryStore func(t *testing.T) RecordingQueryFixture

// RunRecordingQuery は実在の store 実装に対して録画検索の契約を実行する。
func RunRecordingQuery(t *testing.T, newStore NewRecordingQueryStore) {
	t.Helper()
	t.Run("get reports missing and preserves trash facts", func(t *testing.T) { runRecordingQueryGet(t, newStore) })
	t.Run("get reports playback, policy, attempts, and ingest readback fields", func(t *testing.T) { runRecordingQueryGetReadbackFields(t, newStore) })
	t.Run("get reports cm ranges, chapter spans, and encoded asset keep ranges in order", func(t *testing.T) { runRecordingQueryGetShapes(t, newStore) })
	t.Run("list applies every filter axis", func(t *testing.T) { runRecordingQueryFilterAxes(t, newStore) })
	t.Run("keyword target and LIKE characters", func(t *testing.T) { runRecordingQueryKeyword(t, newStore) })
	t.Run("series and trash scope", func(t *testing.T) { runRecordingQuerySeriesAndTrash(t, newStore) })
	t.Run("seriesOf without a series is empty", func(t *testing.T) { runRecordingQuerySeriesOfWithoutSeries(t, newStore) })
	t.Run("keyset order and cursor", func(t *testing.T) { runRecordingQueryCursor(t, newStore) })
	t.Run("continue watching uses playback and watched facts", func(t *testing.T) { runRecordingQueryContinueWatching(t, newStore) })
	t.Run("shelves share filtered population with list", func(t *testing.T) { runRecordingQueryShelves(t, newStore) })
	t.Run("store-less reader sees active copies of every store", func(t *testing.T) { runRecordingQueryWithoutStoreName(t, newStore) })
	t.Run("groups fetch only what is selected and agree with the full row", func(t *testing.T) { runRecordingQueryGroups(t, newStore) })
	t.Run("groups do not change filters, order, or cursors", func(t *testing.T) { runRecordingQueryGroupsKeepListSemantics(t, newStore) })
	t.Run("shelves count each playable recording once", func(t *testing.T) { runRecordingQueryShelfPlayableAssets(t, newStore) })
}

// runRecordingQueryShelfPlayableAssets は、置き場名を持たない読み取りの棚が、再生可能な録画を 1 件ずつ数えることを確かめる。
// 原本のコピーが 2 つの置き場にある録画も 1 件と数え、サムネイルにしか active なコピーが無い録画は再生可能と数えない。
func runRecordingQueryShelfPlayableAssets(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 9, 0, 0, 0, 0, time.UTC)
	f.NewRecording(t, queryRecording("作品B", base, RecordingQueryRecording{Playable: true, ExtraCopyStores: []string{"contract-edge"}}))
	f.NewRecording(t, queryRecording("作品B", base.Add(time.Hour), RecordingQueryRecording{Thumbnail: true}))

	shelves, err := f.StoreWithoutName.Shelves(ctx, store.RecordingFilter{})
	if err != nil {
		t.Fatalf("Shelves() without a configured store: %v", err)
	}
	if len(shelves) != 1 {
		t.Fatalf("Shelves() returned %d groups, want 1: %+v", len(shelves), shelves)
	}
	if got := shelves[0]; got.Count != 2 || got.PlayableCount != 1 || got.UnwatchedCount != 1 {
		t.Fatalf("shelf count/playable/unwatched = %d/%d/%d, want 2/1/1", got.Count, got.PlayableCount, got.UnwatchedCount)
	}
}

// runRecordingQueryWithoutStoreName は置き場名を持たない読み取りが、原本を外した後の encoded 版を
// 全置き場から見ることを確かめる。Get・List・Shelves の 3 経路が同じ可視性を使う。
func runRecordingQueryWithoutStoreName(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	id := f.NewRecording(t, queryRecording("API only copy visibility fixture", time.Date(2026, 10, 8, 0, 0, 0, 0, time.UTC), RecordingQueryRecording{Playable: true}))
	f.ArrangeUntilEncoded(t, id)

	row, err := f.StoreWithoutName.Get(ctx, id, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("Get(%d) without a configured store: %v", id, err)
	}
	if row.OriginalSizeBytes != nil {
		t.Fatalf("original size = %v, want nil after the original copy was removed", row.OriginalSizeBytes)
	}
	// 消えた原本の大きさは、取り込みの値として残る（満杯見込みの標本）。
	if row.CommittedOriginalSizeBytes == nil || *row.CommittedOriginalSizeBytes != 100 {
		t.Fatalf("committed original size = %s, want 100 after the original copy was removed", ptrText(row.CommittedOriginalSizeBytes))
	}
	var available []struct {
		Profile   string `json:"profile"`
		SizeBytes int64  `json:"sizeBytes"`
	}
	if err := json.Unmarshal(row.AvailableEncodedAssets, &available); err != nil {
		t.Fatalf("decoding available encoded assets %s: %v", row.AvailableEncodedAssets, err)
	}
	if len(available) != 1 || available[0].Profile != "api-only" || available[0].SizeBytes != 5678 {
		t.Fatalf("available encoded assets = %+v, want api-only at 5678 bytes", available)
	}

	rows, err := f.StoreWithoutName.List(ctx, store.RecordingFilter{Limit: 10}, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List() without a configured store: %v", err)
	}
	if len(rows) != 1 || rows[0].ID != id || rows[0].OriginalSizeBytes != nil ||
		rows[0].CommittedOriginalSizeBytes == nil || *rows[0].CommittedOriginalSizeBytes != 100 {
		t.Fatalf("List() = %+v, want recording %d with no original size and committed size 100", rows, id)
	}
	if err := json.Unmarshal(rows[0].AvailableEncodedAssets, &available); err != nil {
		t.Fatalf("decoding listed encoded assets %s: %v", rows[0].AvailableEncodedAssets, err)
	}
	if len(available) != 1 || available[0].Profile != "api-only" || available[0].SizeBytes != 5678 {
		t.Fatalf("List() available encoded assets = %+v, want api-only at 5678 bytes", available)
	}

	shelves, err := f.StoreWithoutName.Shelves(ctx, store.RecordingFilter{})
	if err != nil {
		t.Fatalf("Shelves() without a configured store: %v", err)
	}
	if len(shelves) != 1 || shelves[0].PlayableCount != 1 {
		t.Fatalf("Shelves() = %+v, want one playable recording in its shelf", shelves)
	}
}

func runRecordingQueryGetReadbackFields(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	position, written, expected := int64(7_500), int64(1_234), int64(5_678)
	updatedAt := time.Date(2026, 10, 8, 9, 10, 11, 0, time.UTC)
	watchedAt := updatedAt.Add(time.Minute)
	id := f.NewRecording(t, queryRecording("readback fields", updatedAt, RecordingQueryRecording{
		PlaybackPositionMs: &position, PlaybackUpdatedAt: &updatedAt, WatchedAt: &watchedAt,
		KeepOriginal: "until_encoded", EncodeProfiles: []string{"h264", "h265"},
		EncodeAttempts:     []RecordingQueryEncodeAttempt{{Profile: "h265", State: "running"}, {Profile: "h264", State: "failed"}},
		IngestWrittenBytes: &written, IngestExpectedBytes: &expected,
	}))
	row, err := f.Store.Get(ctx, id, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("Get(readback fields): %v", err)
	}
	if row.ResumePositionMs == nil || *row.ResumePositionMs != position || row.ResumePositionUpdatedAt == nil || !row.ResumePositionUpdatedAt.Equal(updatedAt) {
		t.Errorf("Get readback fields ResumePositionMs/ResumePositionUpdatedAt = %v/%v, want %d/%v", ptrText(row.ResumePositionMs), ptrText(row.ResumePositionUpdatedAt), position, updatedAt)
	}
	if row.WatchedAt == nil || !row.WatchedAt.Equal(watchedAt) {
		t.Errorf("Get readback field WatchedAt = %s, want %v", ptrText(row.WatchedAt), watchedAt)
	}
	if row.KeepOriginal != "until_encoded" {
		t.Errorf("Get readback field KeepOriginal = %q, want %q", row.KeepOriginal, "until_encoded")
	}
	if !reflect.DeepEqual(row.EncodeProfiles, []string{"h264", "h265"}) {
		t.Errorf("Get readback field EncodeProfiles = %v, want [h264 h265]", row.EncodeProfiles)
	}
	var attempts []RecordingQueryEncodeAttempt
	if err := json.Unmarshal(row.EncodeAttempts, &attempts); err != nil {
		t.Fatalf("decoding Get readback field EncodeAttempts: %v", err)
	}
	if !reflect.DeepEqual(attempts, []RecordingQueryEncodeAttempt{{Profile: "h264", State: "failed"}, {Profile: "h265", State: "running"}}) {
		t.Errorf("Get readback field EncodeAttempts = %+v, want [{Profile:h264 State:failed} {Profile:h265 State:running}]", attempts)
	}
	if row.IngestWrittenBytes == nil || *row.IngestWrittenBytes != written {
		t.Errorf("Get readback field IngestWrittenBytes = %s, want %d", ptrText(row.IngestWrittenBytes), written)
	}
	if row.IngestExpectedBytes == nil || *row.IngestExpectedBytes != expected {
		t.Errorf("Get readback field IngestExpectedBytes = %s, want %d", ptrText(row.IngestExpectedBytes), expected)
	}
}

// runRecordingQueryGetShapes は読み出しの JSON 形と並びを検査する。仕込みは降順で、読み出しは昇順になる。
// cut は真偽値の JSON、label は空なら null。保持区間の無い版は keepRanges が null。
func runRecordingQueryGetShapes(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 9, 0, 0, 0, 0, time.UTC)
	id := f.NewRecording(t, queryRecording("読み出しの形", base, RecordingQueryRecording{
		CMRanges: [][2]int64{{5000, 6000}, {1000, 2000}},
		ChapterSpans: []RecordingQueryChapterSpan{
			{StartMs: 5000, EndMs: 9000, Label: "本編"},
			{StartMs: 1000, EndMs: 4000, Cut: true},
		},
		EncodedAssets: []RecordingQueryEncodedAsset{
			{Profile: "h265", SizeBytes: 2000, KeepRanges: [][2]int64{{5000, 6000}, {1000, 2000}}},
			{Profile: "h264", SizeBytes: 1000},
		},
	}))
	empty := f.NewRecording(t, queryRecording("何も持たない", base.Add(time.Minute), RecordingQueryRecording{}))

	row, err := f.Store.Get(ctx, id, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("Get(shapes) error = %v", err)
	}
	if !row.CMDetected {
		t.Errorf("Get(shapes) CMDetected = false, want true")
	}
	var cm []struct {
		StartMs int64 `json:"startMs"`
		EndMs   int64 `json:"endMs"`
	}
	if err := json.Unmarshal(row.CMRanges, &cm); err != nil {
		t.Fatalf("decoding CMRanges %s: %v", row.CMRanges, err)
	}
	wantCM := []struct {
		StartMs int64 `json:"startMs"`
		EndMs   int64 `json:"endMs"`
	}{{1000, 2000}, {5000, 6000}}
	if !reflect.DeepEqual(cm, wantCM) {
		t.Errorf("CMRanges = %+v, want %+v", cm, wantCM)
	}

	if !row.ChaptersOwned {
		t.Errorf("Get(shapes) ChaptersOwned = false, want true")
	}
	var spans []struct {
		StartMs int64   `json:"startMs"`
		EndMs   int64   `json:"endMs"`
		Label   *string `json:"label"`
		Cut     bool    `json:"cut"`
	}
	if err := json.Unmarshal(row.ChapterSpans, &spans); err != nil {
		t.Fatalf("decoding ChapterSpans %s: %v", row.ChapterSpans, err)
	}
	local := "本編"
	wantSpans := []struct {
		StartMs int64   `json:"startMs"`
		EndMs   int64   `json:"endMs"`
		Label   *string `json:"label"`
		Cut     bool    `json:"cut"`
	}{{1000, 4000, nil, true}, {5000, 9000, &local, false}}
	if !reflect.DeepEqual(spans, wantSpans) {
		t.Errorf("ChapterSpans = %+v, want %+v", spans, wantSpans)
	}

	// keep は保持区間の JSON 形。null は nil のスライス、[] は空の非 nil として DeepEqual で区別される。
	type keep struct {
		StartMs int64 `json:"startMs"`
		EndMs   int64 `json:"endMs"`
	}
	var assets []struct {
		Profile    string `json:"profile"`
		SizeBytes  int64  `json:"sizeBytes"`
		KeepRanges []keep `json:"keepRanges"`
	}
	if err := json.Unmarshal(row.AvailableEncodedAssets, &assets); err != nil {
		t.Fatalf("decoding AvailableEncodedAssets %s: %v", row.AvailableEncodedAssets, err)
	}
	wantAssets := []struct {
		Profile    string `json:"profile"`
		SizeBytes  int64  `json:"sizeBytes"`
		KeepRanges []keep `json:"keepRanges"`
	}{{"h264", 1000, nil}, {"h265", 2000, []keep{{1000, 2000}, {5000, 6000}}}}
	if !reflect.DeepEqual(assets, wantAssets) {
		t.Errorf("AvailableEncodedAssets = %+v, want %+v", assets, wantAssets)
	}

	bare, err := f.Store.Get(ctx, empty, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("Get(empty) error = %v", err)
	}
	if bare.CMDetected || bare.ChaptersOwned {
		t.Errorf("Get(empty) CMDetected/ChaptersOwned = %v/%v, want false/false", bare.CMDetected, bare.ChaptersOwned)
	}
	if string(bare.ChapterSpans) != "[]" || string(bare.CMRanges) != "[]" {
		t.Errorf("Get(empty) ChapterSpans/CMRanges = %s/%s, want []/[]", bare.ChapterSpans, bare.CMRanges)
	}
}

func runRecordingQueryGet(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	if _, err := f.Store.Get(ctx, -1, store.AllRecordingGroups); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("Get(missing) error = %v, want ErrNotFound", err)
	}
	base := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	trashed := f.NewRecording(t, queryRecording("ごみ箱の行", base, RecordingQueryRecording{Trashed: true}))
	row, err := f.Store.Get(ctx, trashed, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("Get(trashed) error = %v", err)
	}
	if row.ID != trashed || row.DeletedAt == nil {
		t.Fatalf("Get(trashed) = %+v, want row with deleted_at", row)
	}
	purged := f.NewRecording(t, queryRecording("purged row", base.Add(time.Minute), RecordingQueryRecording{Trashed: true, Purged: true}))
	if _, err := f.Store.Get(ctx, purged, store.AllRecordingGroups); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("Get(purged) error = %v, want ErrNotFound", err)
	}
}

func runRecordingQueryFilterAxes(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 2, 0, 0, 0, 0, time.UTC)
	end := base.Add(time.Hour)
	makeMatch := func(title string, start time.Time, networkID, serviceID int32) RecordingQueryRecording {
		return queryRecording(title, start, RecordingQueryRecording{
			Description: "matching description",
			Genres:      []int16{7},
			Site:        "tokyo",
			ChannelType: "BS",
			NetworkID:   networkID,
			ServiceID:   serviceID,
			Status:      "failed",
			Source:      "rule",
			RuleID:      &f.RuleID,
		})
	}
	primary := f.NewRecording(t, makeMatch("News 100% report", base, 11, 21))
	paired := f.NewRecording(t, makeMatch("News 100% report", base.Add(time.Minute), 12, 22))
	ids := []int64{primary, paired}
	add := func(change func(*RecordingQueryRecording)) {
		o := makeMatch("News 100% report", base.Add(2*time.Minute), 11, 21)
		change(&o)
		id := f.NewRecording(t, o)
		ids = append(ids, id)
	}
	add(func(o *RecordingQueryRecording) { o.Genres = []int16{3} })
	add(func(o *RecordingQueryRecording) { o.ChannelType = "GR" })
	add(func(o *RecordingQueryRecording) { o.Site = "osaka" })
	add(func(o *RecordingQueryRecording) { o.NetworkID, o.ServiceID = 11, 22 }) // not one of the allowed service pairs
	add(func(o *RecordingQueryRecording) { o.Status = "finished" })
	add(func(o *RecordingQueryRecording) { o.Source = "manual" })
	add(func(o *RecordingQueryRecording) { o.RuleID = &f.OtherRuleID })
	// 下限の 1 マイクロ秒前。時刻の精度は両方の DB が持つ単位（Postgres の timestamptz と MySQL の DATETIME(6)）に合わせる。
	// 1 ナノ秒前は MySQL が丸めて下限と同じ値になるため、下限の判定を試せない。
	add(func(o *RecordingQueryRecording) { o.StartAt = base.Add(-time.Microsecond) })
	add(func(o *RecordingQueryRecording) { o.StartAt = end })
	add(func(o *RecordingQueryRecording) { o.Title = "News 100x report" }) // % must be literal
	add(func(o *RecordingQueryRecording) { o.Title, o.Description = "No title match", "100% in description" })
	add(func(o *RecordingQueryRecording) { o.Superseded = true })
	// This row matches every value filter but is absent from the supplied ID set.
	excludedByID := f.NewRecording(t, makeMatch("News 100% report", base.Add(3*time.Minute), 11, 21))

	from := base
	idSet := append([]int64(nil), ids...)
	filter := store.RecordingFilter{
		Q:                  "100%",
		QTarget:            "title",
		Genres:             []int16{7},
		ChannelTypes:       []string{"BS"},
		Sites:              []string{"tokyo"},
		Services:           []store.RecordingServiceRef{{NetworkID: 11, ServiceID: 21}, {NetworkID: 12, ServiceID: 22}},
		Status:             "failed",
		EncodeRecordingIDs: &idSet,
		Source:             "rule",
		RuleID:             &f.RuleID,
		From:               &from,
		To:                 &end,
		SortDesc:           true,
		Limit:              100,
	}
	rows, err := f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(all filter axes) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{paired, primary})
	for _, row := range rows {
		if row.ID == excludedByID {
			t.Fatalf("List ignored EncodeRecordingIDs and returned %d", excludedByID)
		}
	}
	filter.EncodeRecordingIDs = &[]int64{}
	rows, err = f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(empty EncodeRecordingIDs) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{})
}

func runRecordingQueryKeyword(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 3, 0, 0, 0, 0, time.UTC)
	literal := f.NewRecording(t, queryRecording("ＮＨＫ 100%_ report", base, RecordingQueryRecording{}))
	wildcardDecoy := f.NewRecording(t, queryRecording("NHK 100xx report", base.Add(time.Minute), RecordingQueryRecording{}))
	description := f.NewRecording(t, queryRecording("別番組", base.Add(2*time.Minute), RecordingQueryRecording{Description: "ＮＨＫ 特集"}))

	filter := store.RecordingFilter{Q: "nhk 100%_", QTarget: "title", SortDesc: true, Limit: 10}
	rows, err := f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(title keyword) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{literal})

	filter = store.RecordingFilter{Q: "ＮＨＫ", SortDesc: true, Limit: 10}
	rows, err = f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(title and description keyword) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{description, wildcardDecoy, literal})
}

func runRecordingQuerySeriesAndTrash(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 4, 0, 0, 0, 0, time.UTC)
	first := f.NewRecording(t, queryRecording("作品A", base, RecordingQueryRecording{}))
	second := f.NewRecording(t, queryRecording("作品A", base.Add(time.Hour), RecordingQueryRecording{}))
	differentSeries := f.NewRecording(t, queryRecording("作品B", base.Add(2*time.Hour), RecordingQueryRecording{}))
	superseded := f.NewRecording(t, queryRecording("作品A", base.Add(3*time.Hour), RecordingQueryRecording{Superseded: true}))
	trashed := f.NewRecording(t, queryRecording("作品A", base.Add(4*time.Hour), RecordingQueryRecording{Trashed: true}))
	f.NewRecording(t, queryRecording("作品A", base.Add(5*time.Hour), RecordingQueryRecording{Trashed: true, Purged: true}))

	filter := store.RecordingFilter{SeriesOf: &first, SortDesc: true, Limit: 20}
	rows, err := f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(seriesOf) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{second, first})

	filter = store.RecordingFilter{Trash: true, SortDesc: true, Limit: 20}
	rows, err = f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(trash) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{trashed})

	filter = store.RecordingFilter{SortDesc: true, Limit: 20}
	rows, err = f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(live) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{superseded, differentSeries, second, first})
}

// 起点の実効シリーズが NULL（自動キーを導出できず、どのルールも当たらない録画）なら
// seriesOf は 0 件。NULL 同士を等しいと見なすと、棚の無い録画を全部集めたハブが返る。
// 存在しない id も 0 件。
func runRecordingQuerySeriesOfWithoutSeries(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 6, 0, 0, 0, 0, time.UTC)
	nullSeries := f.NewRecording(t, queryRecording("【特集】", base, RecordingQueryRecording{}))
	f.NewRecording(t, queryRecording("【再】", base.Add(time.Hour), RecordingQueryRecording{}))
	f.NewRecording(t, queryRecording("アニメ　作品X　第1話", base.Add(2*time.Hour), RecordingQueryRecording{}))

	for name, id := range map[string]int64{"no series": nullSeries, "unknown id": 999999} {
		rows, err := f.Store.List(ctx, store.RecordingFilter{SeriesOf: &id, SortDesc: true, Limit: 20}, store.AllRecordingGroups)
		if err != nil {
			t.Fatalf("List(seriesOf, %s) error = %v", name, err)
		}
		assertRecordingIDs(t, rows, []int64{})
	}
}

func runRecordingQueryCursor(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	start := time.Date(2026, 10, 5, 0, 0, 0, 0, time.UTC)
	first := f.NewRecording(t, queryRecording("同時刻 A", start, RecordingQueryRecording{}))
	middle := f.NewRecording(t, queryRecording("同時刻 B", start, RecordingQueryRecording{}))
	last := f.NewRecording(t, queryRecording("同時刻 C", start, RecordingQueryRecording{}))

	filter := store.RecordingFilter{SortDesc: true, Limit: 3}
	rows, err := f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(desc) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{last, middle, first})

	beforeID := middle
	filter.Before, filter.BeforeID = &start, &beforeID
	rows, err = f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(desc cursor) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{first})

	filter.SortDesc = false
	rows, err = f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(asc cursor) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{last})
}

func runRecordingQueryContinueWatching(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 6, 0, 0, 0, 0, time.UTC)
	updatedEarly := base.Add(time.Hour)
	updatedLate := base.Add(2 * time.Hour)
	position := int64(5000)
	first := f.NewRecording(t, queryRecording("再開 1", base, RecordingQueryRecording{PlaybackPositionMs: &position, PlaybackUpdatedAt: &updatedLate}))
	second := f.NewRecording(t, queryRecording("再開 2", base.Add(time.Minute), RecordingQueryRecording{PlaybackPositionMs: &position, PlaybackUpdatedAt: &updatedEarly}))
	watchedCandidate := f.NewRecording(t, queryRecording("再開済み", base.Add(2*time.Minute), RecordingQueryRecording{PlaybackPositionMs: &position, PlaybackUpdatedAt: &base, NetworkID: 100, ServiceID: 200, Site: "tokyo"}))
	f.NewRecording(t, queryRecording("視聴済みの同一イベント", base.Add(2*time.Minute), RecordingQueryRecording{Watched: true, NetworkID: 100, ServiceID: 200, Site: "osaka"}))
	f.NewRecording(t, queryRecording("失敗", base.Add(3*time.Minute), RecordingQueryRecording{Status: "failed", PlaybackPositionMs: &position}))
	f.NewRecording(t, queryRecording("ごみ箱", base.Add(4*time.Minute), RecordingQueryRecording{Trashed: true, PlaybackPositionMs: &position}))
	f.NewRecording(t, queryRecording("superseded", base.Add(5*time.Minute), RecordingQueryRecording{Superseded: true, PlaybackPositionMs: &position}))
	f.NewRecording(t, queryRecording("位置なし", base.Add(6*time.Minute), RecordingQueryRecording{}))

	filter := store.RecordingFilter{ContinueWatching: true, SortDesc: true, Limit: 10}
	rows, err := f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(continue watching) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{first, second})
	for _, row := range rows {
		if row.ID == watchedCandidate {
			t.Fatalf("List(continue watching) returned an event watched on a sibling recording: %d", watchedCandidate)
		}
	}
	filter.Limit = 1
	rows, err = f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(continue watching limit) error = %v", err)
	}
	assertRecordingIDs(t, rows, []int64{first})
}

func runRecordingQueryShelves(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 7, 0, 0, 0, 0, time.UTC)
	matchGenre := []int16{7}
	first := f.NewRecording(t, queryRecording("作品A", base, RecordingQueryRecording{Genres: matchGenre, Playable: true, NetworkID: 100, ServiceID: 200, Site: "tokyo"}))
	latest := f.NewRecording(t, queryRecording("作品A", base.Add(time.Hour), RecordingQueryRecording{Genres: matchGenre, Playable: true, NetworkID: 100, ServiceID: 200, Site: "tokyo"}))
	f.NewRecording(t, queryRecording("作品A", base.Add(30*time.Minute), RecordingQueryRecording{
		Genres: matchGenre, Status: "failed", Playable: true, NetworkID: 100, ServiceID: 200, Site: "tokyo",
	}))
	// A watched row outside the filter still marks the same broadcast event watched.
	f.NewRecording(t, queryRecording("作品A", base, RecordingQueryRecording{Genres: []int16{3}, Watched: true, NetworkID: 100, ServiceID: 200, Site: "osaka"}))

	filter := store.RecordingFilter{Genres: matchGenre, Status: "finished", SortDesc: true, Limit: 10}
	list, err := f.Store.List(ctx, filter, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("List(shelf filter) error = %v", err)
	}
	assertRecordingIDs(t, list, []int64{latest, first})
	shelves, err := f.Store.Shelves(ctx, filter)
	if err != nil {
		t.Fatalf("Shelves(filter) error = %v", err)
	}
	if len(shelves) != 1 {
		t.Fatalf("Shelves(filter) returned %d groups, want 1: %+v", len(shelves), shelves)
	}
	shelf := shelves[0]
	if shelf.Count != int64(len(list)) || shelf.Count != 2 {
		t.Fatalf("shelf count = %d, list rows = %d, want 2", shelf.Count, len(list))
	}
	if shelf.PlayableCount != 2 || shelf.UnwatchedCount != 1 {
		t.Fatalf("playable/unwatched = %d/%d, want 2/1", shelf.PlayableCount, shelf.UnwatchedCount)
	}
	if shelf.Title != "作品A" || shelf.RepresentativeID != latest || !shelf.LatestStartAt.Equal(base.Add(time.Hour)) {
		t.Fatalf("shelf representative = %+v, want latest recording %d", shelf, latest)
	}
}

func queryRecording(title string, start time.Time, options RecordingQueryRecording) RecordingQueryRecording {
	options.Title = title
	options.StartAt = start
	return options
}

func assertRecordingIDs(t *testing.T, rows []store.RecordingQueryRow, want []int64) {
	t.Helper()
	got := make([]int64, len(rows))
	for i, row := range rows {
		got[i] = row.ID
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("recording IDs = %v, want %v", got, want)
	}
}

// ptrText は失敗メッセージ用に、ポインタの指す値を表す。nil は "nil" になる。
func ptrText[T any](p *T) string {
	if p == nil {
		return "nil"
	}
	return fmt.Sprint(*p)
}
