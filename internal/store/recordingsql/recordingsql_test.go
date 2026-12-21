package recordingsql

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

// markDialect は値ごとに番号付きのプレースホルダ（@1, @2, ...）を返し、積んだ値を覚える。
// 共通の組み立てが値を SQL に埋め込まず、書いた順に Arg を呼んでいるかを、方言の DB なしで確かめる。
type markDialect struct {
	args []any
}

func (d *markDialect) Arg(v any) string {
	d.args = append(d.args, v)
	return fmt.Sprintf("@%d", len(d.args))
}

func (d *markDialect) OriginalJoin() string {
	return "\nLEFT JOIN media_assets a ON a.recording_id = r.id AND a.store = " + d.Arg("store-name")
}

func (d *markDialect) PlaybackOriginalJoin() string {
	return "\nLEFT JOIN LATERAL (SELECT " + d.Arg("playback-original") + ") po ON true"
}

func (d *markDialect) GroupColumns(g store.RecordingGroups) string {
	return fmt.Sprintf(", g%d_%s", g, d.Arg(fmt.Sprintf("group-%d", g)))
}

func (d *markDialect) Keyword(col, value string) string { return col + " LIKE " + d.Arg(value) }

func (d *markDialect) GenresOverlap(genres []int16) string { return "genres && " + d.Arg(genres) }

func (d *markDialect) InStrings(col string, values []string) string {
	marks := make([]string, len(values))
	for i, v := range values {
		marks[i] = d.Arg(v)
	}
	return col + " IN (" + strings.Join(marks, ", ") + ")"
}

func (d *markDialect) InIDs(col string, values []int64) string {
	if len(values) == 0 {
		return "FALSE"
	}
	return col + " = ANY(" + d.Arg(values) + ")"
}

func (*markDialect) ScanDest(dest any) any                 { return dest }
func (*markDialect) Finish(*store.RecordingQueryRow) error { return nil }

// fullFilter は全項目を埋めた条件。SQL 中の別の語や数字とも、ほかの値とも部分文字列で重ならない
// 値にして、embeddedValues が 1 つずつ埋め込みを検出できるようにする。
func fullFilter() store.RecordingFilter {
	before := time.Date(2020, 2, 10, 0, 0, 0, 0, time.UTC)
	from := before.Add(-24 * time.Hour)
	to := before.Add(24 * time.Hour)
	id, rule, series := int64(1010101), int64(7070707), int64(4242424)
	encode := []int64{9191919}
	return store.RecordingFilter{
		Q: "needle-q", Genres: []int16{1357, 2468}, ChannelTypes: []string{"GR"}, Sites: []string{"site-a", "site-b"},
		Services: []store.RecordingServiceRef{{NetworkID: 32736, ServiceID: 31313}},
		Status:   "finished", Source: "source-z", RuleID: &rule, From: &from, To: &to,
		EncodeRecordingIDs: &encode, SeriesOf: &series, Before: &before, BeforeID: &id,
		SortDesc: true, Limit: 5151,
	}
}

// embeddedValues は fullFilter の値が SQL の文字列に現れたら埋め込みとみなす文字列。
// fullFilter の文字列と数値を 1 つずつ挙げる。日付は 3 つとも年 2020 で代表させる。
var embeddedValues = []string{
	"needle-q", "1357", "2468", "GR", "site-a", "site-b", "32736", "31313", "finished", "source-z",
	"7070707", "2020", "9191919", "4242424", "1010101", "5151",
}

// assertMarksInOrder は SQL 中のプレースホルダが @1 から順に 1 回ずつ現れることを確かめる。
// 引数の順と SQL 中の出現順がずれると、どちらの方言でも値が別の列に束縛される。
func assertMarksInOrder(t *testing.T, sql string, n int) {
	t.Helper()
	pos := -1
	for i := 1; i <= n; i++ {
		mark := fmt.Sprintf("@%d", i)
		// @1 が @10 の前半に一致しないよう、後ろが数字でない出現を探す。
		idx := -1
		for off := 0; ; {
			j := strings.Index(sql[off:], mark)
			if j < 0 {
				break
			}
			end := off + j + len(mark)
			if end == len(sql) || sql[end] < '0' || sql[end] > '9' {
				if idx >= 0 {
					t.Fatalf("%s appears twice in:\n%s", mark, sql)
				}
				idx = off + j
			}
			off = end
		}
		if idx < 0 {
			t.Fatalf("%s missing from:\n%s", mark, sql)
		}
		if idx < pos {
			t.Fatalf("%s appears before the previous placeholder in:\n%s", mark, sql)
		}
		pos = idx
	}
}

func TestListBindsValuesInWrittenOrder(t *testing.T) {
	for groups := store.RecordingGroups(0); groups <= store.AllRecordingGroups; groups++ {
		d := &markDialect{}
		sql, _, err := List(d, fullFilter(), groups)
		if err != nil {
			t.Fatal(err)
		}
		assertMarksInOrder(t, sql, len(d.args))
		for _, literal := range embeddedValues {
			if strings.Contains(sql, literal) {
				t.Fatalf("groups %v: value %q is embedded in the SQL text:\n%s", groups, literal, sql)
			}
		}
	}
}

func TestGetBindsValuesInWrittenOrder(t *testing.T) {
	for groups := store.RecordingGroups(0); groups <= store.AllRecordingGroups; groups++ {
		d := &markDialect{}
		sql, _ := Get(d, 987654, groups)
		assertMarksInOrder(t, sql, len(d.args))
		if strings.Contains(sql, "987654") {
			t.Fatalf("recording id is embedded in the SQL text:\n%s", sql)
		}
		if got := d.args[len(d.args)-1]; got != int64(987654) {
			t.Fatalf("last arg = %v, want the recording id", got)
		}
	}
}

// 同じ入力からは同じ文と引数が組まれる。文が揺れると PostgreSQL の文の再利用が効かない。
func TestListIsDeterministic(t *testing.T) {
	first, firstArgs := buildList(t)
	for range 20 {
		sql, args := buildList(t)
		if sql != first || fmt.Sprint(args) != fmt.Sprint(firstArgs) {
			t.Fatalf("List built a different statement for the same input")
		}
	}
}

func buildList(t *testing.T) (string, []any) {
	t.Helper()
	d := &markDialect{}
	sql, _, err := List(d, fullFilter(), store.AllRecordingGroups)
	if err != nil {
		t.Fatal(err)
	}
	return sql, d.args
}

// 選んだグループだけが定義の順に SELECT に並び、要る JOIN が足される。
func TestProjectionSelectsGroupsInDefinitionOrder(t *testing.T) {
	d := &markDialect{}
	sql, p := Get(d, 1, store.RecordingGroupViewing|store.RecordingGroupDrop)
	drop := strings.Index(sql, fmt.Sprintf("g%d_", store.RecordingGroupDrop))
	viewing := strings.Index(sql, fmt.Sprintf("g%d_", store.RecordingGroupViewing))
	if drop < 0 || viewing < 0 || drop > viewing {
		t.Fatalf("groups not in definition order:\n%s", sql)
	}
	if strings.Contains(sql, fmt.Sprintf("g%d_", store.RecordingGroupMedia)) {
		t.Fatalf("unselected group projected:\n%s", sql)
	}
	for _, join := range []string{"drop_stats", "recording_playback_positions pp"} {
		if !strings.Contains(sql, join) {
			t.Fatalf("missing JOIN %q:\n%s", join, sql)
		}
	}
	if len(p.groups) != 2 {
		t.Fatalf("projection scans %d groups, want 2", len(p.groups))
	}
}

func TestListRejectsHalfCursor(t *testing.T) {
	f := fullFilter()
	f.BeforeID = nil
	if _, _, err := List(&markDialect{}, f, 0); err == nil {
		t.Fatal("List accepted before without beforeId")
	}
}
