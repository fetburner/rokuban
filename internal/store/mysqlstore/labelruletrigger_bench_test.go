package mysqlstore

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// labelRuleTriggerBenchEnv を "1" にすると、TestLabelRuleTrigger_MySQLInsertBenchmark が
// 今のトリガーと 00025 より前のトリガーで、録画 1 件の書き込みの時間を交互に測る。
const labelRuleTriggerBenchEnv = "ROKUBAN_BENCH_MYSQL_LABEL_TRIGGER"

// labelRuleViewTriggers は 00025 より前のトリガーである（00012 と同じ定義）。
// 当たりのビューを新しい録画の ID で絞って読む。比べるためだけに、使い捨ての DB で付け替える。
var labelRuleViewTriggers = [2]string{`CREATE TRIGGER recordings_label_rule_sync_insert AFTER INSERT ON recordings FOR EACH ROW
BEGIN
    INSERT INTO label_rule_hits (recording_id, label_rule_id)
    SELECT w.recording_id, w.label_rule_id
    FROM label_rule_winners w
    WHERE w.recording_id = NEW.id AND w.label_rule_id IS NOT NULL;
END`, `CREATE TRIGGER recordings_label_rule_sync_update AFTER UPDATE ON recordings FOR EACH ROW
BEGIN
    IF NOT (OLD.title <=> NEW.title) THEN
        DELETE FROM label_rule_hits WHERE recording_id = NEW.id;
        INSERT INTO label_rule_hits (recording_id, label_rule_id)
        SELECT w.recording_id, w.label_rule_id
        FROM label_rule_winners w
        WHERE w.recording_id = NEW.id AND w.label_rule_id IS NOT NULL;
    END IF;
END`}

// labelRuleTriggerNames は、付け替える 2 つのトリガーの名前である（labelRuleViewTriggers と同じ順）。
var labelRuleTriggerNames = [2]string{"recordings_label_rule_sync_insert", "recordings_label_rule_sync_update"}

// readLabelRuleTriggers は今のトリガーの定義を SHOW CREATE TRIGGER で読む。
func readLabelRuleTriggers(t *testing.T, ctx context.Context, db *sql.DB) [2]string {
	t.Helper()
	var defs [2]string
	for i, trigger := range labelRuleTriggerNames {
		var name, sqlMode, charset, collation, dbCollation string
		var created sql.NullTime
		if err := db.QueryRowContext(ctx, "SHOW CREATE TRIGGER "+trigger).Scan(
			&name, &sqlMode, &defs[i], &charset, &collation, &dbCollation, &created); err != nil {
			t.Fatalf("reading trigger %s: %v", trigger, err)
		}
	}
	return defs
}

// useLabelRuleTriggers は 2 つのトリガーを defs に付け替える。
func useLabelRuleTriggers(t *testing.T, db *sql.DB, defs [2]string) {
	t.Helper()
	for i, trigger := range labelRuleTriggerNames {
		execFixture(t, db, "DROP TRIGGER "+trigger)
		execFixture(t, db, defs[i])
	}
}

// addBenchLabelRules は、ラベル規則が want 本になるまで足す。最後の 1 本だけが、規則が want 本のときに
// measureTriggeredUpdate が付けるタイトルに当たり、ほかはどの録画にも当たらない。分布の録画は
// トリガーを外して入れたので当たりを持たず、どの規則にも当たらないことで当たりのビューと一致したままになる。
func addBenchLabelRules(t *testing.T, ctx context.Context, db *sql.DB, want int) {
	t.Helper()
	var have int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM label_rules`).Scan(&have); err != nil {
		t.Fatalf("counting label rules: %v", err)
	}
	labelRules := NewLabelRules(db)
	for i := have; i < want; i++ {
		keyword := fmt.Sprintf("当たらない規則 %03d", i)
		if i == want-1 {
			keyword = fmt.Sprintf("規則 %d 本", want)
		}
		if _, err := labelRules.Create(ctx, "series", keyword, keyword, int32(i%5)); err != nil {
			t.Fatalf("creating benchmark label rule %d: %v", i, err)
		}
	}
}

// measureTriggeredUpdate は、タイトルを変える UPDATE を trials 回測り、中央値を返す。
// UPDATE のトリガーは、タイトルが変わるときだけ当たりを作り直す。round ごとに別の録画を、
// ラベル規則が labelRules 本のときにだけ当たるタイトルへ変える。
func measureTriggeredUpdate(t *testing.T, ctx context.Context, f *recordingIndexFixture, labelRules, round, trials int) time.Duration {
	t.Helper()
	samples := make([]time.Duration, trials)
	for i := range samples {
		row := f.rows[(round*trials+i)*97%len(f.rows)]
		start := time.Now()
		if _, err := f.db.ExecContext(ctx, `UPDATE recordings SET title = ? WHERE id = ?`,
			fmt.Sprintf("分布 %d 改題 %d 規則 %d 本", row.id, round, labelRules), row.id); err != nil {
			t.Fatalf("updating recording title: %v", err)
		}
		samples[i] = time.Since(start)
	}
	slices.Sort(samples)
	return samples[len(samples)/2]
}

// explainLabelRuleTriggerSelect は、トリガーの中の SELECT を同じ形の単独の文にして EXPLAIN ANALYZE し、
// 全体の実時間と、最も多く行を読んだ段の行数を返す。NEW.id と NEW.title は、トリガーの中と同じく
// 最適化の時点で定数にならないよう、ユーザー変数に置き換える（定数にすると、オプティマイザが
// ビューを読む前に結果を決めてしまい、トリガーの中の読み方を表さない）。
func explainLabelRuleTriggerSelect(t *testing.T, ctx context.Context, f *recordingIndexFixture, insertTrigger string, id int64, title string) (float64, float64, string) {
	t.Helper()
	tree := explainTriggerSelect(t, ctx, f, "EXPLAIN ANALYZE ", insertTrigger, id, title)
	var totalMs, maxRows float64
	for i, line := range strings.Split(tree, "\n") {
		actual := planActual.FindStringSubmatch(line)
		if actual == nil {
			continue
		}
		last, _ := strconv.ParseFloat(actual[2], 64)
		rows, _ := strconv.ParseFloat(actual[3], 64)
		loops, _ := strconv.ParseFloat(actual[4], 64)
		if i == 0 {
			totalMs = last
		}
		maxRows = max(maxRows, rows*loops)
	}
	return totalMs, maxRows, tree
}

// explainLabelRuleTriggerPlan は、トリガーの中の SELECT の計画だけを EXPLAIN FORMAT=TREE で返す。
func explainLabelRuleTriggerPlan(t *testing.T, ctx context.Context, f *recordingIndexFixture, insertTrigger string, id int64, title string) string {
	t.Helper()
	return explainTriggerSelect(t, ctx, f, "EXPLAIN FORMAT=TREE ", insertTrigger, id, title)
}

// explainTriggerSelect は、トリガーの中の SELECT の NEW.id と NEW.title をユーザー変数に置き換え、
// prefix（EXPLAIN の種類）を付けて実行した結果を返す。
func explainTriggerSelect(t *testing.T, ctx context.Context, f *recordingIndexFixture, prefix, insertTrigger string, id int64, title string) string {
	t.Helper()
	start := strings.Index(insertTrigger, "SELECT ")
	end := strings.LastIndex(insertTrigger, ";")
	if start < 0 || end < start {
		t.Fatalf("no SELECT in the insert trigger:\n%s", insertTrigger)
	}
	text := insertTrigger[start:end]
	text = strings.ReplaceAll(strings.ReplaceAll(text, "NEW.id", "@bench_new_id"), "NEW.title", "@bench_new_title")
	conn, err := f.db.Conn(ctx)
	if err != nil {
		t.Fatalf("opening a connection for EXPLAIN: %v", err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(ctx, `SET @bench_new_id = ?, @bench_new_title = ?`, id, title); err != nil {
		t.Fatalf("setting the trigger's NEW values: %v", err)
	}
	var tree string
	if err := conn.QueryRowContext(ctx, prefix+text).Scan(&tree); err != nil {
		t.Fatalf("explaining the trigger SELECT: %v", err)
	}
	return tree
}

// TestLabelRuleTrigger_MySQLInsertBenchmark は、ラベル規則の数と履歴の件数を変えて、
// 今のトリガー（新しいタイトル 1 件に対して label_rules を引く）と 00025 より前のトリガー
// （当たりのビューを ID で絞って読む）で、録画 1 件の INSERT とタイトルを変える UPDATE の時間を
// 同じ DB で交互に測る。トリガーの中の SELECT の実行計画も出す。判定はせず、
// どちらのトリガーでも当たりがビューの勝者と一致することだけを確かめる。
func TestLabelRuleTrigger_MySQLInsertBenchmark(t *testing.T) {
	if os.Getenv(labelRuleTriggerBenchEnv) != "1" {
		t.Skipf("%s is not 1", labelRuleTriggerBenchEnv)
	}
	ctx := context.Background()
	const trials = 9
	for _, history := range []int{17_630, 73_000} {
		t.Run(fmt.Sprintf("history_%d", history), func(t *testing.T) {
			rows := generateRecordingIndexRows(recordingIndexSpec{history: history, seed: 2653})
			f := loadRecordingIndexRows(t, rows)
			var version string
			if err := f.db.QueryRowContext(ctx, "SELECT VERSION()").Scan(&version); err != nil {
				t.Fatalf("reading the server version: %v", err)
			}
			t.Logf("MySQL %s, client %s/%s %d CPU, %d recordings", version, runtime.GOOS, runtime.GOARCH, runtime.NumCPU(), len(rows))
			current := readLabelRuleTriggers(t, ctx, f.db)
			if strings.Contains(current[0], "label_rule_winners") {
				t.Fatal("the current insert trigger still reads label_rule_winners")
			}
			round := 0
			planned := map[string]bool{}
			for _, labelRules := range []int{0, 100} {
				addBenchLabelRules(t, ctx, f.db, labelRules)
				// ラベル規則が 100 本のとき、ビューのトリガーは 1 件に十数秒かかる（17,630 件で 17.9 秒）ので、
				// ビューは 1 回だけ、1 件ずつ測る。
				variants := []string{"current", "view", "current", "view"}
				if labelRules > 0 {
					variants = variants[:3]
				}
				for _, variant := range variants {
					defs := current
					n := trials
					if variant == "view" {
						defs = labelRuleViewTriggers
						if labelRules > 0 {
							n = 1
						}
					}
					useLabelRuleTriggers(t, f.db, defs)
					var totalMs, maxRows float64
					var tree string
					if variant == "current" || labelRules == 0 {
						totalMs, maxRows, tree = explainLabelRuleTriggerSelect(t, ctx, f, defs[0], rows[len(rows)/2].id, "分布 1")
					} else {
						// ビューの SELECT の EXPLAIN ANALYZE は INSERT 1 件と同じだけかかるので、計画だけを見る。
						tree = explainLabelRuleTriggerPlan(t, ctx, f, defs[0], rows[len(rows)/2].id, "分布 1")
					}
					insert := measureTriggeredInsert(t, ctx, f, n)
					update := measureTriggeredUpdate(t, ctx, f, labelRules, round, n)
					round++
					t.Logf("label_rules=%d %s: insert median=%v update median=%v (of %d); trigger SELECT explain=%.3fms max rows=%g",
						labelRules, variant, insert.Round(10*time.Microsecond), update.Round(10*time.Microsecond), n, totalMs, maxRows)
					if !planned[fmt.Sprint(labelRules, variant)] {
						planned[fmt.Sprint(labelRules, variant)] = true
						planned[variant] = true
						t.Logf("label_rules=%d %s: trigger SELECT plan\n%s", labelRules, variant, tree)
					}
				}
				useLabelRuleTriggers(t, f.db, current)
				assertLabelRuleHitsMatchWinners(t, f.db, countLabelRuleHits(t, ctx, f.db))
			}
		})
	}
}

// countLabelRuleHits は当たりの行数を返す。
func countLabelRuleHits(t *testing.T, ctx context.Context, db *sql.DB) int {
	t.Helper()
	var n int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM label_rule_hits`).Scan(&n); err != nil {
		t.Fatalf("counting label rule hits: %v", err)
	}
	return n
}
