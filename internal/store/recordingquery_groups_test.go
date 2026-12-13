package store

import "testing"

// TestRecordingGroupsWithDependencies は導出が読む依存先を固定する。依存先を外すと、
// encodeStatus がチャプター未所有の cut を awaiting_review にできず、cutStale が現在の
// チャプターと比べられず、playbackUrl が録画の取り消し・失敗を見られない
// （api.recordingFromListFields、recordingMediaURLs）。
func TestRecordingGroupsWithDependencies(t *testing.T) {
	for _, tc := range []struct {
		requested RecordingGroups
		want      RecordingGroups
	}{
		{0, 0},
		{RecordingGroupDrop, RecordingGroupDrop},
		{RecordingGroupMedia, RecordingGroupMedia | RecordingGroupChapters | RecordingGroupIngest},
		{RecordingGroupEncode, RecordingGroupEncode | RecordingGroupMedia | RecordingGroupChapters | RecordingGroupIngest},
		{RecordingGroupChapters, RecordingGroupChapters},
		{RecordingGroupDrop | RecordingGroupViewing, RecordingGroupDrop | RecordingGroupViewing},
		{AllRecordingGroups, AllRecordingGroups},
	} {
		if got := tc.requested.WithDependencies(); got != tc.want {
			t.Errorf("%v.WithDependencies() = %v, want %v", tc.requested, got, tc.want)
		}
	}
}

func TestRecordingQueryRowGroups(t *testing.T) {
	row := RecordingQueryRow{RecordingDrop: &RecordingDrop{}, RecordingViewing: &RecordingViewing{}}
	if got, want := row.Groups(), RecordingGroupDrop|RecordingGroupViewing; got != want {
		t.Fatalf("Groups() = %v, want %v", got, want)
	}
	if got := (RecordingQueryRow{}).Groups(); got != 0 {
		t.Fatalf("Groups() of a base-only row = %v, want base", got)
	}
	if got := (RecordingGroupDrop | RecordingGroupSeries).String(); got != "drop|series" {
		t.Fatalf("String() = %q, want drop|series", got)
	}
}
