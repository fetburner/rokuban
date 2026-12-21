package contracttest

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

// recordingGroupSubsets は選択グループの全部分集合（基本情報だけの 0 を含む）を返す。
func recordingGroupSubsets() []store.RecordingGroups {
	var singles []store.RecordingGroups
	for g := store.RecordingGroups(1); g <= store.AllRecordingGroups; g <<= 1 {
		if store.AllRecordingGroups&g != 0 {
			singles = append(singles, g)
		}
	}
	subsets := make([]store.RecordingGroups, 0, 1<<len(singles))
	for mask := 0; mask < 1<<len(singles); mask++ {
		var g store.RecordingGroups
		for i, single := range singles {
			if mask&(1<<i) != 0 {
				g |= single
			}
		}
		subsets = append(subsets, g)
	}
	return subsets
}

// groupValues は行の各グループの値を、グループ名をキーに取り出す。nil は取得していないグループ。
func groupValues(row store.RecordingQueryRow) map[string]any {
	return map[string]any{
		"drop":     row.RecordingDrop,
		"media":    row.RecordingMedia,
		"ingest":   row.RecordingIngest,
		"encode":   row.RecordingEncode,
		"cm":       row.RecordingCM,
		"chapters": row.RecordingChapters,
		"series":   row.RecordingSeries,
		"viewing":  row.RecordingViewing,
	}
}

// assertPartialRowAgrees は部分取得の行が、要求に依存先を足したグループだけを持ち、持つグループと基本情報が
// 全グループ取得の行と一致することを確かめる。
func assertPartialRowAgrees(t *testing.T, label string, requested store.RecordingGroups, got, full store.RecordingQueryRow) {
	t.Helper()
	want := requested.WithDependencies()
	if got.Groups() != want {
		t.Fatalf("%s with %v: groups = %v, want %v", label, requested, got.Groups(), want)
	}
	if !reflect.DeepEqual(got.RecordingBase, full.RecordingBase) {
		t.Fatalf("%s with %v: base = %+v, want %+v", label, requested, got.RecordingBase, full.RecordingBase)
	}
	gotValues, fullValues := groupValues(got), groupValues(full)
	for name, value := range gotValues {
		if reflect.ValueOf(value).IsNil() {
			continue
		}
		if !reflect.DeepEqual(value, fullValues[name]) {
			t.Fatalf("%s with %v: group %s = %+v, want %+v", label, requested, name, value, fullValues[name])
		}
	}
}

// runRecordingQueryGroups は、グループの全組合せについて、取得したグループだけが行にあり、その値が
// 全グループ取得と一致すること、取得していないグループの読み出しが正常値を返さないことを確かめる。
// 値の仕込みは多くの項目で違う値にしてあり、その項目どうしで Scan の宛先を入れ替えると全グループ取得の
// 検査（assertRichGroupValues）で落ちる。型の違う項目どうしは、Scan のエラーか同じ検査で落ちる（text と
// jsonb の組は Scan が通り、値の検査で落ちる）。同じ値の項目（PlaybackStore と OriginalStore、偽の
// HasIngestableRecord と HasAbnormallyEndedRecord、nil の CM の試行 3 列）どうしの入れ替えは落ちない。
// 何も仕込まない録画は、
// 取得したグループの NULL・空・0 が「取得していない」と区別されることを確かめる。
func runRecordingQueryGroups(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 10, 0, 0, 0, 0, time.UTC)
	position, written, expected := int64(7_500), int64(1_234), int64(5_678)
	updatedAt := base.Add(time.Hour)
	watchedAt := base.Add(2 * time.Hour)
	rich := f.NewRecording(t, queryRecording("全グループの値", base, RecordingQueryRecording{
		Playable:           true,
		DropStats:          &RecordingQueryDropStats{Packets: 1_000, Drops: 22, Errors: 33, Scrambled: 44},
		PlaybackPositionMs: &position, PlaybackUpdatedAt: &updatedAt, WatchedAt: &watchedAt,
		KeepOriginal: "until_encoded", EncodeProfiles: []string{"h264", "h265"},
		EncodeAttempts:     []RecordingQueryEncodeAttempt{{Profile: "h265", State: "running"}},
		IngestWrittenBytes: &written, IngestExpectedBytes: &expected,
		CMRanges:      [][2]int64{{1000, 2000}},
		ChapterSpans:  []RecordingQueryChapterSpan{{StartMs: 0, EndMs: 4000, Label: "本編"}},
		EncodedAssets: []RecordingQueryEncodedAsset{{Profile: "h264", SizeBytes: 2_000, KeepRanges: [][2]int64{{0, 4000}}}},
	}))
	bare := f.NewRecording(t, queryRecording("何も持たない", base.Add(time.Minute), RecordingQueryRecording{}))

	fullRich, err := f.Store.Get(ctx, rich, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("Get(rich, all) error = %v", err)
	}
	assertRichGroupValues(t, fullRich, position, written, expected, updatedAt, watchedAt)
	fullBare, err := f.Store.Get(ctx, bare, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("Get(bare, all) error = %v", err)
	}
	assertBareGroupValues(t, fullBare)

	for _, groups := range recordingGroupSubsets() {
		for _, c := range []struct {
			id   int64
			full store.RecordingQueryRow
		}{{rich, fullRich}, {bare, fullBare}} {
			row, err := f.Store.Get(ctx, c.id, groups)
			if err != nil {
				t.Fatalf("Get(%d, %v) error = %v", c.id, groups, err)
			}
			assertPartialRowAgrees(t, "Get", groups, row, c.full)
		}
		rows, err := f.Store.List(ctx, store.RecordingFilter{SortDesc: true, Limit: 10}, groups)
		if err != nil {
			t.Fatalf("List(%v) error = %v", groups, err)
		}
		assertRecordingIDs(t, rows, []int64{bare, rich})
		assertPartialRowAgrees(t, "List bare", groups, rows[0], fullBare)
		assertPartialRowAgrees(t, "List rich", groups, rows[1], fullRich)
	}

	// 取得していないグループの項目は、ゼロ値（未計測・未視聴・0 件）として読めてはならない。
	baseOnly, err := f.Store.Get(ctx, rich, 0)
	if err != nil {
		t.Fatalf("Get(rich, base) error = %v", err)
	}
	for name, read := range map[string]func(){
		"drop":     func() { _ = baseOnly.HasMeasuredDropSummary },
		"media":    func() { _ = baseOnly.OriginalSizeBytes },
		"ingest":   func() { _ = baseOnly.CommittedOriginalSizeBytes },
		"encode":   func() { _ = baseOnly.KeepOriginal },
		"cm":       func() { _ = baseOnly.CMDetected },
		"chapters": func() { _ = baseOnly.ChaptersOwned },
		"series":   func() { _ = baseOnly.Series },
		"viewing":  func() { _ = baseOnly.WatchedAt },
	} {
		if !panics(read) {
			t.Errorf("reading the unfetched %s group returned a value instead of failing", name)
		}
	}
}

func panics(read func()) (panicked bool) {
	defer func() { panicked = recover() != nil }()
	read()
	return false
}

// assertRichGroupValues は全グループを仕込んだ録画の値を、項目ごとに確かめる。
func assertRichGroupValues(t *testing.T, row store.RecordingQueryRow, position, written, expected int64, updatedAt, watchedAt time.Time) {
	t.Helper()
	if row.DropPackets != 1_000 || row.DropDrops != 22 || row.DropErrors != 33 || row.DropScrambled != 44 || !row.HasMeasuredDropSummary {
		t.Errorf("drop = %+v, want packets/drops/errors/scrambled 1000/22/33/44 measured", *row.RecordingDrop)
	}
	if row.OriginalSizeBytes == nil || *row.OriginalSizeBytes != 100 || row.OriginalStore == nil || row.PlaybackStore == nil || row.PlaybackGeneration == nil {
		t.Errorf("media size/original store/playback store/generation = %s/%s/%s/%s, want 100 and present stores and generation",
			ptrText(row.OriginalSizeBytes), ptrText(row.OriginalStore), ptrText(row.PlaybackStore), ptrText(row.PlaybackGeneration))
	}
	var assets []struct {
		Profile   string `json:"profile"`
		SizeBytes int64  `json:"sizeBytes"`
	}
	if err := json.Unmarshal(row.AvailableEncodedAssets, &assets); err != nil || len(assets) != 1 || assets[0].Profile != "h264" || assets[0].SizeBytes != 2_000 {
		t.Errorf("available encoded assets = %s (%v), want h264 at 2000 bytes", row.AvailableEncodedAssets, err)
	}
	if row.CommittedOriginalSizeBytes == nil || *row.CommittedOriginalSizeBytes != 100 || row.HasIngestableRecord || row.HasAbnormallyEndedRecord {
		t.Errorf("ingest original/ingestable/abnormal = %s/%v/%v, want 100/false/false",
			ptrText(row.CommittedOriginalSizeBytes), row.HasIngestableRecord, row.HasAbnormallyEndedRecord)
	}
	if row.IngestWrittenBytes == nil || *row.IngestWrittenBytes != written || row.IngestExpectedBytes == nil || *row.IngestExpectedBytes != expected || row.IngestObservedAt == nil {
		t.Errorf("ingest written/expected/observed = %s/%s/%s, want %d/%d/present",
			ptrText(row.IngestWrittenBytes), ptrText(row.IngestExpectedBytes), ptrText(row.IngestObservedAt), written, expected)
	}
	if row.KeepOriginal != "until_encoded" || !reflect.DeepEqual(row.EncodeProfiles, []string{"h264", "h265"}) {
		t.Errorf("encode keep/profiles = %q/%v, want until_encoded/[h264 h265]", row.KeepOriginal, row.EncodeProfiles)
	}
	var attempts []RecordingQueryEncodeAttempt
	if err := json.Unmarshal(row.EncodeAttempts, &attempts); err != nil || !reflect.DeepEqual(attempts, []RecordingQueryEncodeAttempt{{Profile: "h265", State: "running"}}) {
		t.Errorf("encode attempts = %s (%v), want h265 running", row.EncodeAttempts, err)
	}
	if row.CMDetect || !row.CMDetected || row.CMAttemptState != nil || row.CMAttemptStage != nil || row.CMAttemptError != nil {
		t.Errorf("cm detect/detected/attempt = %v/%v/%s, want false/true/nil", row.CMDetect, row.CMDetected, ptrText(row.CMAttemptState))
	}
	var cm []struct {
		StartMs int64 `json:"startMs"`
		EndMs   int64 `json:"endMs"`
	}
	if err := json.Unmarshal(row.CMRanges, &cm); err != nil || len(cm) != 1 || cm[0].StartMs != 1000 || cm[0].EndMs != 2000 {
		t.Errorf("cm ranges = %s (%v), want [1000, 2000)", row.CMRanges, err)
	}
	var spans []struct {
		StartMs int64 `json:"startMs"`
		EndMs   int64 `json:"endMs"`
	}
	if !row.ChaptersOwned {
		t.Errorf("chapters owned = false, want true")
	}
	if err := json.Unmarshal(row.ChapterSpans, &spans); err != nil || len(spans) != 1 || spans[0].EndMs != 4000 {
		t.Errorf("chapter spans = %s (%v), want [0, 4000)", row.ChapterSpans, err)
	}
	if row.ResumePositionMs == nil || *row.ResumePositionMs != position ||
		row.ResumePositionUpdatedAt == nil || !row.ResumePositionUpdatedAt.Equal(updatedAt) ||
		row.WatchedAt == nil || !row.WatchedAt.Equal(watchedAt) {
		t.Errorf("viewing position/updated/watched = %s/%s/%s, want %d/%v/%v",
			ptrText(row.ResumePositionMs), ptrText(row.ResumePositionUpdatedAt), ptrText(row.WatchedAt), position, updatedAt, watchedAt)
	}
}

// assertBareGroupValues は何も仕込まない録画で、取得したグループが NULL・空・0 を値として持つことを確かめる。
func assertBareGroupValues(t *testing.T, row store.RecordingQueryRow) {
	t.Helper()
	if row.Groups() != store.AllRecordingGroups {
		t.Fatalf("bare groups = %v, want all", row.Groups())
	}
	if row.HasMeasuredDropSummary || row.DropPackets != 0 {
		t.Errorf("bare drop = %+v, want unmeasured zeros", *row.RecordingDrop)
	}
	if row.OriginalSizeBytes != nil || row.CommittedOriginalSizeBytes != nil || row.IngestWrittenBytes != nil {
		t.Errorf("bare media/ingest = %s/%s/%s, want nil/nil/nil", ptrText(row.OriginalSizeBytes), ptrText(row.CommittedOriginalSizeBytes), ptrText(row.IngestWrittenBytes))
	}
	if row.KeepOriginal != "always" || len(row.EncodeProfiles) != 0 || row.ChaptersOwned || row.CMDetected {
		t.Errorf("bare encode/chapters/cm = %q/%v/%v/%v, want always/empty/false/false", row.KeepOriginal, row.EncodeProfiles, row.ChaptersOwned, row.CMDetected)
	}
	if row.ResumePositionMs != nil || row.WatchedAt != nil {
		t.Errorf("bare viewing = %s/%s, want nil/nil", ptrText(row.ResumePositionMs), ptrText(row.WatchedAt))
	}
}

// runRecordingQueryGroupsKeepListSemantics は、グループを選んでも、一覧の絞り込み・並び・カーソルが
// 全グループ取得と同じ行を返すことを確かめる。続きから見るは再生位置（Viewing のJOIN）で絞って並べるので、
// Viewing を選ばなくても同じ結果になる。
func runRecordingQueryGroupsKeepListSemantics(t *testing.T, newStore NewRecordingQueryStore) {
	f := newStore(t)
	ctx := context.Background()
	base := time.Date(2026, 10, 11, 0, 0, 0, 0, time.UTC)
	position := int64(5000)
	early, late := base.Add(time.Hour), base.Add(2*time.Hour)
	var ids []int64
	for i, updated := range []time.Time{late, early, late.Add(time.Minute)} {
		ids = append(ids, f.NewRecording(t, queryRecording("並び", base.Add(time.Duration(i)*time.Minute), RecordingQueryRecording{
			PlaybackPositionMs: &position, PlaybackUpdatedAt: &updated, Genres: []int16{5},
		})))
	}
	f.NewRecording(t, queryRecording("絞り込みの外", base.Add(10*time.Minute), RecordingQueryRecording{Genres: []int16{6}}))

	for _, filter := range []store.RecordingFilter{
		{ContinueWatching: true, SortDesc: true, Limit: 2},
		{Genres: []int16{5}, SortDesc: true, Limit: 2},
		{Genres: []int16{5}, Limit: 2},
		{Genres: []int16{5}, SortDesc: true, Limit: 2, Before: ptrTo(base.Add(2 * time.Minute)), BeforeID: &ids[2]},
		{Genres: []int16{5}, Limit: 2, Before: ptrTo(base), BeforeID: &ids[0]},
	} {
		want, err := f.Store.List(ctx, filter, store.AllRecordingGroups)
		if err != nil {
			t.Fatalf("List(%+v, all) error = %v", filter, err)
		}
		if len(want) == 0 {
			t.Fatalf("List(%+v, all) returned no rows; the case does not exercise ordering", filter)
		}
		wantIDs := make([]int64, len(want))
		for i, row := range want {
			wantIDs[i] = row.ID
		}
		for _, groups := range []store.RecordingGroups{0, store.RecordingGroupDrop, store.RecordingGroupSeries} {
			got, err := f.Store.List(ctx, filter, groups)
			if err != nil {
				t.Fatalf("List(%+v, %v) error = %v", filter, groups, err)
			}
			assertRecordingIDs(t, got, wantIDs)
		}
	}
}

func ptrTo[T any](v T) *T { return &v }
