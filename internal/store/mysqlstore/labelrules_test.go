package mysqlstore

import (
	"database/sql"
	"errors"
	"testing"

	"github.com/fetburner/rokuban/internal/mysqltest"
)

// readLabelRuleHit は録画の当たりを返す。当たりが無ければ exists は false を返す。
func readLabelRuleHit(t *testing.T, db *sql.DB, recordingID int64) (ruleID int64, exists bool) {
	t.Helper()
	err := db.QueryRowContext(t.Context(), `SELECT label_rule_id FROM label_rule_hits WHERE recording_id = ?`, recordingID).Scan(&ruleID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false
	}
	if err != nil {
		t.Fatalf("reading label rule hit for recording %d: %v", recordingID, err)
	}
	return ruleID, true
}

// TestLabelRuleHitsFollowRecordingTitles は、録画のタイトルの変更で当たりが付け替わることを確かめる。
// 同期のトリガーの UPDATE 側が無いと、無関係だった録画が一致する場合でも当たりは作られない。
func TestLabelRuleHitsFollowRecordingTitles(t *testing.T) {
	t.Parallel()
	db := mysqltest.SetupDB(t)
	ctx := t.Context()
	rule, err := NewLabelRules(db).Create(ctx, "series", "作品X", "作品X", 0)
	if err != nil {
		t.Fatalf("Create(rule) error = %v", err)
	}
	recordingID := seedLabelRuleRecording(t, db, "無関係")
	if _, exists := readLabelRuleHit(t, db, recordingID); exists {
		t.Fatal("unrelated recording has a label rule hit after insert")
	}

	execFixture(t, db, `UPDATE recordings SET title = '作品X 第1話' WHERE id = ?`, recordingID)
	if got, exists := readLabelRuleHit(t, db, recordingID); !exists || got != rule.ID {
		t.Fatalf("hit after title change to a match = (%d, %t), want rule %d", got, exists, rule.ID)
	}
	var series string
	if err := db.QueryRowContext(ctx, `SELECT value FROM recording_series WHERE recording_id = ?`, recordingID).Scan(&series); err != nil {
		t.Fatalf("reading recording series: %v", err)
	}
	if series != "作品X" {
		t.Fatalf("recording_series value = %q, want the rule value 作品X", series)
	}

	execFixture(t, db, `UPDATE recordings SET title = '無関係 2' WHERE id = ?`, recordingID)
	if _, exists := readLabelRuleHit(t, db, recordingID); exists {
		t.Fatal("hit remains after the title stopped matching")
	}
}

// TestLabelRuleWinnerNormalizesWidth は、Postgres の normalize_search_text が写す全 63 字
// （全角英大文字・小文字・数字・全角空白）を、タイトルとキーワードの両方で半角の小文字へ
// 正規化して照合することを確かめる。写し間違いは 1 字でも不一致になる。
func TestLabelRuleWinnerNormalizesWidth(t *testing.T) {
	t.Parallel()
	const fullWidth = "ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ０１２３４５６７８９\u3000"
	// 全角の大文字と小文字は、どちらも半角の小文字になる。
	const halfWidth = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz0123456789 "
	if n := len([]rune(fullWidth)); n != 63 {
		t.Fatalf("fixture has %d runes, want 63", n)
	}
	db := mysqltest.SetupDB(t)
	ctx := t.Context()
	rule, err := NewLabelRules(db).Create(ctx, "series", "作品Z", halfWidth+"x", 0)
	if err != nil {
		t.Fatalf("Create(rule) error = %v", err)
	}
	recordingID := seedLabelRuleRecording(t, db, fullWidth+"x")
	if got, exists := readLabelRuleHit(t, db, recordingID); !exists || got != rule.ID {
		t.Fatalf("hit for full-width title = (%d, %t), want rule %d", got, exists, rule.ID)
	}
	// 同じ字を全角のキーワードで書いても、同じ当たりになる。
	rule2, err := NewLabelRules(db).Create(ctx, "series", "作品W", fullWidth+"y", 9)
	if err != nil {
		t.Fatalf("Create(full-width keyword) error = %v", err)
	}
	recordingID2 := seedLabelRuleRecording(t, db, halfWidth+"y")
	if got, exists := readLabelRuleHit(t, db, recordingID2); !exists || got != rule2.ID {
		t.Fatalf("hit for half-width title with full-width keyword = (%d, %t), want rule %d", got, exists, rule2.ID)
	}
}

// TestLabelRuleValueKeyFollowsValue は、value_key が Go の series_key から書かれ、
// value を変えれば値も変わることを確かめる。キーの無い値は拒む。
func TestLabelRuleValueKeyFollowsValue(t *testing.T) {
	t.Parallel()
	db := mysqltest.SetupDB(t)
	ctx := t.Context()
	labelRules := NewLabelRules(db)
	rule, err := labelRules.Create(ctx, "series", "NHK高校講座 数学I", "数学", 0)
	if err != nil {
		t.Fatalf("Create(rule) error = %v", err)
	}
	if rule.ValueKey != "NHK高校講座" {
		t.Fatalf("created value key = %q, want NHK高校講座", rule.ValueKey)
	}
	updated, err := labelRules.Update(ctx, rule.ID, "作品Y", "作品Y", 0)
	if err != nil {
		t.Fatalf("Update(rule) error = %v", err)
	}
	if updated.ValueKey != "作品Y" {
		t.Fatalf("updated value key = %q, want 作品Y", updated.ValueKey)
	}
	if _, err := labelRules.Create(ctx, "series", "【】", "記号", 0); err == nil {
		t.Fatal("Create(value without a series key) succeeded, want error")
	}
}

// assertLabelRuleHitsMatchWinners は、全録画の当たりが当たりのビュー label_rule_winners と一致することを確かめる。
// ビューは全件の再評価が読む勝者の定義で、トリガーはこれと同じ勝者を 1 件ずつ書く。
func assertLabelRuleHitsMatchWinners(t *testing.T, db *sql.DB, wantHits int) {
	t.Helper()
	ctx := t.Context()
	rows, err := db.QueryContext(ctx, `
SELECT w.recording_id, w.label_rule_id, h.label_rule_id
FROM label_rule_winners w
LEFT JOIN label_rule_hits h ON h.recording_id = w.recording_id
WHERE NOT (h.label_rule_id <=> w.label_rule_id)`)
	if err != nil {
		t.Fatalf("comparing label rule hits with the winners view: %v", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var recordingID int64
		var winner, hit sql.NullInt64
		if err := rows.Scan(&recordingID, &winner, &hit); err != nil {
			t.Fatalf("scanning mismatch: %v", err)
		}
		t.Errorf("recording %d: hit %v, want the view's winner %v", recordingID, hit, winner)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("reading mismatches: %v", err)
	}
	var hits int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM label_rule_hits`).Scan(&hits); err != nil {
		t.Fatalf("counting label rule hits: %v", err)
	}
	if hits != wantHits {
		t.Fatalf("label rule hits = %d, want %d", hits, wantHits)
	}
}

// TestLabelRuleTriggersMatchWinnersView は、録画の INSERT と UPDATE のトリガーが書く当たりが、
// 全件の再評価が読むビューの勝者と同じになることを確かめる。トリガーはビューを通さずに
// 同じ照合の式を新しいタイトル 1 件に当てるので、優先度・同じ優先度での ID 順・
// LIKE の特殊文字・全角の正規化のどれかがずれると、ここで不一致になる。
func TestLabelRuleTriggersMatchWinnersView(t *testing.T) {
	t.Parallel()
	db := mysqltest.SetupDB(t)
	ctx := t.Context()
	labelRules := NewLabelRules(db)
	create := func(value, keyword string, priority int32) int64 {
		t.Helper()
		rule, err := labelRules.Create(ctx, "series", value, keyword, priority)
		if err != nil {
			t.Fatalf("Create(%q) error = %v", keyword, err)
		}
		return rule.ID
	}
	broad := create("作品A", "作品A", 0)
	episode := create("作品A 第", "作品A 第", 5)
	news := create("ニュース", "ニュース", 3)
	create("ニュース速報", "ニュース速報", 3) // news と同じ優先度で ID が後なので勝たない。
	percent := create("五割", "50%", 0)
	underscore := create("下線", "a_b", 0)
	bang := create("感嘆", "x!y", 0)

	titles := map[string]int64{
		"作品A 第1話":  episode,
		"作品Ａ 第２話":  episode,
		"作品a 総集編":  broad,
		"ニュース速報 夜": news,
		"50% 増量":   percent,
		"500 増量":   0,
		"a_b の話":   underscore,
		"axb の話":   0,
		"x!y の話":   bang,
		"xy の話":    0,
		"無関係":      0,
	}
	ids := map[string]int64{}
	wantHits := 0
	for title, want := range titles {
		ids[title] = seedLabelRuleRecording(t, db, title)
		if want != 0 {
			wantHits++
			if got, exists := readLabelRuleHit(t, db, ids[title]); !exists || got != want {
				t.Errorf("hit for %q after insert = (%d, %t), want rule %d", title, got, exists, want)
			}
		}
	}
	assertLabelRuleHitsMatchWinners(t, db, wantHits)

	// タイトルを変えると当たりが付け替わり、タイトル以外の変更では変わらない。
	execFixture(t, db, `UPDATE recordings SET title = '作品A 第3話' WHERE id = ?`, ids["無関係"])
	execFixture(t, db, `UPDATE recordings SET title = '無関係' WHERE id = ?`, ids["50% 増量"])
	execFixture(t, db, `UPDATE recordings SET title = 'ａ＿ｂ' WHERE id = ?`, ids["axb の話"])
	execFixture(t, db, `UPDATE recordings SET status = 'finished' WHERE id = ?`, ids["作品a 総集編"])
	if got, exists := readLabelRuleHit(t, db, ids["無関係"]); !exists || got != episode {
		t.Errorf("hit after retitling to a match = (%d, %t), want rule %d", got, exists, episode)
	}
	if _, exists := readLabelRuleHit(t, db, ids["50% 増量"]); exists {
		t.Error("hit remains after the title stopped matching")
	}
	// 全角の下線は半角に写らないので、a_b には当たらない。
	if _, exists := readLabelRuleHit(t, db, ids["axb の話"]); exists {
		t.Error("full-width underscore matched the a_b rule")
	}
	assertLabelRuleHitsMatchWinners(t, db, wantHits)
}
