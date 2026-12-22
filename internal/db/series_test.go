package db

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/db/sqlcgen"
)

// seriesKey は実際の SQL 関数を呼ぶ。テストが期待値を Go 側に写すと、関数の
// 本体を変えたときに写した側だけが古くなる（不変条件 8「実装の定数と比較する
// テストは何も主張していない」の裏返しで、ここは SQL の答えをリテラルと比べる）。
func seriesKey(t *testing.T, pool *pgxpool.Pool, title string) *string {
	t.Helper()
	var got *string
	if err := pool.QueryRow(context.Background(),
		"SELECT public.series_key($1)", title).Scan(&got); err != nil {
		t.Fatalf("calling series_key(%q): %v", title, err)
	}
	return got
}

func ptr[T any](v T) *T { return &v }

// series_key は記号の除去 → 話数の除去 → 枠名を 1 語飛ばしてから最初の空白で
// 切る、の順で棚のキーを作る。空・記号のみのタイトルでは NULL を返す。
//
// 期待値はリテラルで書く（実装と同じ式を書き写すと何も主張しなくなる）。
func TestSeriesKey_ShelfKey(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)

	cases := []struct {
		name  string
		title string
		want  *string
	}{
		{"枠名を飛ばして最初の空白で切る", "アニメ　烏は主を選ばない　第05話", ptr("烏は主を選ばない")},
		{"枠名 TVアニメ も飛ばす", "TVアニメ 呪術廻戦 #12", ptr("呪術廻戦")},
		{"枠名 日5 も飛ばす", "日5 機動戦士ガンダム", ptr("機動戦士ガンダム")},
		// 枠名を飛ばすのは「枠名 + 空白 + 作品名」の形だけ。空白が無ければ
		// 枠名は作品名の一部として残る（過剰併合の棚として目に見える形）。
		{"区切りの無い枠名は飛ばさない", "アニメ", ptr("アニメ")},
		{"角括弧を除去する", "[新]鬼滅の刃 第2話", ptr("鬼滅の刃")},
		{"隅付き括弧を除去する", "【再】アイドルマスター シャイニーカラーズ", ptr("アイドルマスター")},
		{"末尾の ー は落とさない", "アイドルマスター", ptr("アイドルマスター")},
		// 記号のみ・空は NULL。NULL を返すことで「何も主張しない棚」を作らない。
		{"記号のみは NULL", "【特集】", nil},
		{"空白のみは NULL", "　　　", nil},
		{"話数だけは NULL", "第5話", nil},
		{"空文字は NULL", "", nil},
		{"枠名だけは NULL", "アニメ　", nil},
		// LIKE の特殊文字は棚のキーとしてそのまま残る（エスケープは読み出し側）。
		{"% はそのまま残る", "ニュース 100%", ptr("ニュース")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := seriesKey(t, pool, tc.title)
			switch {
			case tc.want == nil && got != nil:
				t.Errorf("series_key(%q) = %q, want NULL", tc.title, *got)
			case tc.want != nil && got == nil:
				t.Errorf("series_key(%q) = NULL, want %q", tc.title, *tc.want)
			case tc.want != nil && *got != *tc.want:
				t.Errorf("series_key(%q) = %q, want %q", tc.title, *got, *tc.want)
			}
		})
	}
}

// like_escape は LIKE の特殊文字（\ % _）を文字として扱えるようにする。
// これが無いと `100%` が 54 件の棚に当たり、`アニメ_` が全件に当たる。
func TestLikeEscape_EscapesLikeMetacharacters(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	ctx := context.Background()

	cases := []struct {
		in   string
		want string
	}{
		{"100%", `100\%`},
		{"アニメ_", `アニメ\_`},
		{`C:\番組`, `C:\\番組`},
		{"ふつう", "ふつう"},
	}

	for _, tc := range cases {
		t.Run(tc.in, func(t *testing.T) {
			var got string
			if err := pool.QueryRow(ctx, "SELECT public.like_escape($1)", tc.in).Scan(&got); err != nil {
				t.Fatalf("calling like_escape: %v", err)
			}
			if got != tc.want {
				t.Errorf("like_escape(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

// labelRuleWinner は実際の SQL 関数を呼ぶ。
func labelRuleWinner(t *testing.T, pool *pgxpool.Pool, title string) *int64 {
	t.Helper()
	var got *int64
	if err := pool.QueryRow(context.Background(),
		"SELECT public.label_rule_winner($1)", title).Scan(&got); err != nil {
		t.Fatalf("calling label_rule_winner(%q): %v", title, err)
	}
	return got
}

func createLabelRule(t *testing.T, pool *pgxpool.Pool, value, keyword string, priority int32) int64 {
	t.Helper()
	rule, err := sqlcgen.New(pool).CreateLabelRule(context.Background(), sqlcgen.CreateLabelRuleParams{
		Key:      "series",
		Value:    value,
		Keyword:  keyword,
		Priority: priority,
	})
	if err != nil {
		t.Fatalf("creating label rule %q/%q: %v", value, keyword, err)
	}
	return rule.ID
}

// 勝者は priority DESC, id ASC の先頭。同順位で勝者が不定だと、評価のたびに棚が
// 入れ替わる。
func TestLabelRuleWinner_PriorityThenIDOrder(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)

	// 同じキーワードに当たる 2 本。id の小さい方が勝つ。
	lowID := createLabelRule(t, pool, "作品A", "作品", 0)
	highID := createLabelRule(t, pool, "作品B", "作品", 0)
	if lowID > highID {
		t.Fatalf("label_rules ids = %d, %d; want the first created to have the smaller id", lowID, highID)
	}
	if got := labelRuleWinner(t, pool, "アニメ　作品　第1話"); got == nil || *got != lowID {
		t.Errorf("winner = %v, want the smaller id %d (same priority must resolve by id ASC)", got, lowID)
	}

	// 包含するキーワード「作品X」は「作品」を含む。同順位では id の小さい「作品」が勝つ。
	createLabelRule(t, pool, "作品X枠", "作品X", 0)
	if got := labelRuleWinner(t, pool, "作品X第1話"); got == nil || *got != lowID {
		t.Errorf("winner for 作品X第1話 = %v, want the smaller id %d: 作品, which 作品X contains, wins by id ASC", got, lowID)
	}

	// priority が高い方が id に関わらず勝つ。
	newer := createLabelRule(t, pool, "作品C", "作品", 5)
	if got := labelRuleWinner(t, pool, "アニメ　作品　第1話"); got == nil || *got != newer {
		t.Errorf("winner = %v, want the higher priority rule %d", got, newer)
	}

	// 当たらないタイトルには勝者が居ない = 行を作らない（不変条件 10）。
	if got := labelRuleWinner(t, pool, "無関係な番組"); got != nil {
		t.Errorf("winner = %v, want nil for a title no rule matches", *got)
	}
}

// キーワード中の LIKE 特殊文字は文字として照合する。`100%` がメタ文字として
// 効くと、棚が壊れる（実データで 54 件に当たった）。
//
// **これは pgstore の keywordClause と同じ dialect であることの検査でもある**: Go 側だけ
// エスケープして SQL 側の like_escape を壊すと、ここが落ちる。
func TestLabelRuleWinner_KeywordMetacharactersAreLiteral(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)

	percent := createLabelRule(t, pool, "進捗", "100%", 0)
	underscore := createLabelRule(t, pool, "アニメ枠", "アニメ_", 0)

	if got := labelRuleWinner(t, pool, "特集 100% 達成"); got == nil || *got != percent {
		t.Errorf("winner for a literal %% keyword = %v, want %d", got, percent)
	}
	// `100x` は `100%` に当たってはならない（% がメタ文字なら当たる）。
	if got := labelRuleWinner(t, pool, "特集 100x 達成"); got != nil {
		t.Errorf("winner = %v, want nil: %% must not match 100x", *got)
	}
	if got := labelRuleWinner(t, pool, "アニメ_特別編"); got == nil || *got != underscore {
		t.Errorf("winner for a literal _ keyword = %v, want %d", got, underscore)
	}
	// `アニメX` は `アニメ_` に当たってはならない。
	if got := labelRuleWinner(t, pool, "アニメX特別編"); got != nil {
		t.Errorf("winner = %v, want nil: _ must not match アニメX", *got)
	}

	// キーワード `Q\R` のバックスラッシュは文字として照合する。`QR特集` には当たってはならない
	// （like_escape を外すと `\R` が `R` になり、`QR特集` に当たる）。
	backslash := createLabelRule(t, pool, "バックスラッシュ枠", `Q\R`, 0)
	if got := labelRuleWinner(t, pool, `Q\R特集`); got == nil || *got != backslash {
		t.Errorf("winner for a literal backslash keyword = %v, want %d", got, backslash)
	}
	if got := labelRuleWinner(t, pool, "QR特集"); got != nil {
		t.Errorf("winner = %v, want nil: a backslash in the keyword must not match QR特集", *got)
	}
}

// label_rule_match は、当たる番組名に対して勝者の id と value_key を 1 行返す。
// 当たらない番組名には 0 行を返す。境界の表は epg_series_test.go の予約の表が持つ。
func TestLabelRuleMatch_ReturnsWinnerRowOrNone(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	ctx := context.Background()

	winner := createLabelRule(t, pool, "作品枠", "作品", 0)

	var id int64
	var valueKey string
	rows, err := pool.Query(ctx, "SELECT id, value_key FROM public.label_rule_match($1)", "アニメ　作品　第1話")
	if err != nil {
		t.Fatalf("label_rule_match for a matching title: %v", err)
	}
	var count int
	for rows.Next() {
		count++
		if err := rows.Scan(&id, &valueKey); err != nil {
			t.Fatalf("scanning label_rule_match: %v", err)
		}
	}
	rows.Close()
	if count != 1 || id != winner || valueKey != "作品枠" {
		t.Errorf("label_rule_match for a matching title = %d rows (%d, %q), want 1 row (%d, %q)",
			count, id, valueKey, winner, "作品枠")
	}

	rows, err = pool.Query(ctx, "SELECT id FROM public.label_rule_match($1)", "無関係な番組")
	if err != nil {
		t.Fatalf("label_rule_match for a non-matching title: %v", err)
	}
	count = 0
	for rows.Next() {
		count++
	}
	rows.Close()
	if count != 0 {
		t.Errorf("label_rule_match for a non-matching title = %d rows, want 0", count)
	}
}

// 正規化で NULL になる値は CHECK で弾く。何も主張しないルールを作らせない
// （不変条件 10）。
func TestLabelRules_ValueThatNormalizesToNullIsRejected(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	ctx := context.Background()

	for _, value := range []string{"", "　", "【】", "第5話"} {
		t.Run(value, func(t *testing.T) {
			_, err := pool.Exec(ctx,
				"INSERT INTO label_rules (key, value, keyword) VALUES ('series', $1, 'kw')", value)
			assertPgError(t, err, "23514") // check_violation
		})
	}

	// キーワードが空のルールも作らせない（全件に当たる棚になる）。
	_, err := pool.Exec(ctx,
		"INSERT INTO label_rules (key, value, keyword) VALUES ('series', '作品', '  ')")
	assertPgError(t, err, "23514")

	// key は series だけ（M8 のうちは表現不可能にする）。
	_, err = pool.Exec(ctx,
		"INSERT INTO label_rules (key, value, keyword) VALUES ('genre', '作品', 'kw')")
	assertPgError(t, err, "23514")
}

// recording_series は分類ルールが当たればその値、当たらなければ自動キー。
// ルールの値ではなく id を当たりに持つので、値の変更は JOIN で即座に効く。
func TestRecordingSeries_ViewPrefersWinner(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	ctx := context.Background()

	ruleID := createLabelRule(t, pool, "NHK高校講座", "日本史", 0)
	later := createLabelRule(t, pool, "古典", "日本史", 1)

	matched := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.EventID = 1
		p.Title = "NHK高校講座　日本史　第1回"
		p.ProgramStartAt = time.Now()
	})
	unmatched := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.EventID = 2
		p.Title = "無関係な番組"
		p.ProgramStartAt = time.Now()
	})

	if got := recordingSeriesValue(t, pool, matched); got != "古典" {
		t.Errorf("matched recording series = %q, want the winner's value 古典", got)
	}
	if got := recordingSeriesValue(t, pool, unmatched); got != "無関係な番組" {
		t.Errorf("unmatched recording series = %q, want the automatic key", got)
	}

	// 勝者の値だけを変えると、当たりの行はそのままで実効の値が変わる。
	if _, err := sqlcgen.New(pool).UpdateLabelRule(ctx, sqlcgen.UpdateLabelRuleParams{
		ID: later, Value: "日本史", Keyword: "日本史", Priority: 1,
	}); err != nil {
		t.Fatalf("updating the winner's value: %v", err)
	}
	if got := recordingSeriesValue(t, pool, matched); got != "日本史" {
		t.Errorf("after changing the winner's value, series = %q, want 日本史", got)
	}

	// 勝者を消すと、次点に移らず自動キーへ落ちる（当たりは勝者しか持たない。
	// CASCADE は安全網でしかない）。全件再評価が次点に移す。
	if _, err := sqlcgen.New(pool).DeleteLabelRule(ctx, later); err != nil {
		t.Fatalf("deleting the winner: %v", err)
	}
	if got := recordingSeriesValue(t, pool, matched); got != "NHK高校講座" {
		t.Errorf("after deleting the winner, series = %q, want the automatic key", got)
	}

	// 再評価すると次点のルールに移る。
	if _, err := sqlcgen.New(pool).ApplyLabelRuleReevaluation(ctx); err != nil {
		t.Fatalf("re-evaluating after the winner was deleted: %v", err)
	}
	if got := recordingSeriesValue(t, pool, matched); got != "NHK高校講座" {
		t.Errorf("after re-evaluating, series = %q, want the remaining rule's value", got)
	}
	if hits := labelRuleHits(t, pool, matched); len(hits) != 1 || hits[0] != ruleID {
		t.Errorf("hits after re-evaluation = %v, want [%d] (the next rule must take over)", hits, ruleID)
	}
}

// トリガーは「既存の当たりを消す → 勝者がいれば入れる」の 2 段。upsert だけに
// すると、当たらなくなった録画に古い当たりが残る。
func TestRecordingsLabelRuleTrigger_FollowsTitleUpdates(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	ctx := context.Background()

	createLabelRule(t, pool, "日本史", "日本史", 0)
	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.EventID = 1
		p.Title = "NHK高校講座　日本史　第1回"
		p.ProgramStartAt = time.Now()
	})

	if hits := labelRuleHits(t, pool, id); len(hits) != 1 {
		t.Fatalf("hits after insert = %v, want 1 row", hits)
	}

	// タイトルが当たらなくなったら、当たりは消える（行を作らない）。
	if _, err := pool.Exec(ctx, "UPDATE recordings SET title = '別の番組' WHERE id = $1", id); err != nil {
		t.Fatalf("updating the title: %v", err)
	}
	if hits := labelRuleHits(t, pool, id); len(hits) != 0 {
		t.Errorf("hits after the title stopped matching = %v, want none", hits)
	}

	// 当たるタイトルへ戻すと、また入る。
	if _, err := pool.Exec(ctx, "UPDATE recordings SET title = 'NHK高校講座　日本史　第2回' WHERE id = $1", id); err != nil {
		t.Fatalf("restoring a matching title: %v", err)
	}
	if hits := labelRuleHits(t, pool, id); len(hits) != 1 {
		t.Errorf("hits after the title matched again = %v, want 1 row", hits)
	}

	// title 以外の更新では当たりに触らない（UPDATE OF title だけに付ける）。
	if _, err := pool.Exec(ctx, "UPDATE recordings SET status = 'finished' WHERE id = $1", id); err != nil {
		t.Fatalf("updating an unrelated column: %v", err)
	}
	if hits := labelRuleHits(t, pool, id); len(hits) != 1 {
		t.Errorf("hits after an unrelated update = %v, want 1 row", hits)
	}
}

// 全件再評価は差分だけ適用する。変化が無ければ何も書かない（デッドタプルを
// 毎パス作らない）。
func TestApplyLabelRuleReevaluation_AppliesOnlyDifferences(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	ctx := context.Background()
	q := sqlcgen.New(pool)

	createLabelRule(t, pool, "日本史", "日本史", 0)
	matched := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.EventID = 1
		p.Title = "NHK高校講座　日本史　第1回"
		p.ProgramStartAt = time.Now()
	})
	dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.EventID = 2
		p.Title = "無関係な番組"
		p.ProgramStartAt = time.Now()
	})

	// トリガーが既に正しい状態を作っている。変化は無い。
	changed, err := q.ApplyLabelRuleReevaluation(ctx)
	if err != nil {
		t.Fatalf("re-evaluating: %v", err)
	}
	if changed != 0 {
		t.Errorf("changed = %d, want 0 (nothing differs)", changed)
	}

	// 新しいルールを足すと、当たる録画だけが変わる。
	createLabelRule(t, pool, "NHK", "NHK", 1)
	changed, err = q.ApplyLabelRuleReevaluation(ctx)
	if err != nil {
		t.Fatalf("re-evaluating after adding a rule: %v", err)
	}
	if changed != 1 {
		t.Errorf("changed = %d, want 1 (only the matching recording)", changed)
	}
	if got := recordingSeriesValue(t, pool, matched); got != "NHK" {
		t.Errorf("series = %q, want NHK", got)
	}

	// ルールを全部消すと、当たりの行が落ちて自動キーへ戻る。
	rules, err := q.ListLabelRules(ctx)
	if err != nil {
		t.Fatalf("listing label rules: %v", err)
	}
	for _, rule := range rules {
		if _, err := q.DeleteLabelRule(ctx, rule.ID); err != nil {
			t.Fatalf("deleting label rule %d: %v", rule.ID, err)
		}
	}
	if changed, err = q.ApplyLabelRuleReevaluation(ctx); err != nil {
		t.Fatalf("re-evaluating after deleting every rule: %v", err)
	} else if changed != 0 {
		t.Errorf("changed = %d, want 0 (CASCADE already removed the stale hit)", changed)
	}
	if got := recordingSeriesValue(t, pool, matched); got != "NHK高校講座" {
		t.Errorf("series = %q, want the automatic key after every rule was deleted", got)
	}
}

// recordingSeriesValue は recording_series ビューから実効シリーズを読む。
func recordingSeriesValue(t *testing.T, pool *pgxpool.Pool, recordingID int64) string {
	t.Helper()
	var got *string
	if err := pool.QueryRow(context.Background(),
		"SELECT value FROM recording_series WHERE recording_id = $1", recordingID).Scan(&got); err != nil {
		t.Fatalf("reading recording_series for %d: %v", recordingID, err)
	}
	if got == nil {
		return "<NULL>"
	}
	return *got
}

// labelRuleHits は録画の当たりのルール id を読む（順序は id 昇順）。
func labelRuleHits(t *testing.T, pool *pgxpool.Pool, recordingID int64) []int64 {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		"SELECT label_rule_id FROM label_rule_hits WHERE recording_id = $1 ORDER BY label_rule_id", recordingID)
	if err != nil {
		t.Fatalf("reading label_rule_hits for %d: %v", recordingID, err)
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("scanning label_rule_hits: %v", err)
		}
		out = append(out, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterating label_rule_hits: %v", err)
	}
	return out
}

// title が変わらない UPDATE（UpsertInPlaceRecording と catalog rescue は title を
// 無条件に書く）では、当たりの行を書き直さない。`UPDATE OF title` は SET 句に
// title があれば値が同じでも発火するので、トリガーの WHEN で止める。
// 行が書き直されたかは xmin（DELETE → INSERT なら新しい tx の xid になる）で見る。
func TestRecordingsLabelRuleTrigger_SkipsUpdatesThatKeepTheTitle(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	ctx := context.Background()

	createLabelRule(t, pool, "日本史", "日本史", 0)
	id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.EventID = 1
		p.Title = "NHK高校講座　日本史　第1回"
		p.ProgramStartAt = time.Now()
	})

	hitXmin := func() string {
		t.Helper()
		var x string
		if err := pool.QueryRow(ctx,
			"SELECT xmin::text FROM label_rule_hits WHERE recording_id = $1", id).Scan(&x); err != nil {
			t.Fatalf("reading the hit row's xmin: %v", err)
		}
		return x
	}

	before := hitXmin()
	if _, err := pool.Exec(ctx, "UPDATE recordings SET title = title WHERE id = $1", id); err != nil {
		t.Fatalf("updating with the same title: %v", err)
	}
	if after := hitXmin(); after != before {
		t.Errorf("hit row xmin %s -> %s: an UPDATE that kept the title rewrote the hit", before, after)
	}

	// 逆方向: title が変われば（当たるままでも）従来どおり再評価する。
	if _, err := pool.Exec(ctx,
		"UPDATE recordings SET title = 'NHK高校講座　日本史　第2回' WHERE id = $1", id); err != nil {
		t.Fatalf("updating with a new title: %v", err)
	}
	if after := hitXmin(); after == before {
		t.Errorf("hit row xmin stayed %s: a changed title was not re-evaluated", before)
	}
}
