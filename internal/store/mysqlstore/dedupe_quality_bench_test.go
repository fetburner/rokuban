package mysqlstore

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/store/contracttest"
)

// dedupeQualityBenchEnv を "1" にすると、TestRulerDedupeQuality_MySQLCost が重複排除の SQL の費用を、
// 抑制元の述語ごと・データの形ごとに測る。PostgreSQL の TestRulerDedupeQuality_Cost と同じ分布にする。
const dedupeQualityBenchEnv = "ROKUBAN_BENCH_MYSQL_DEDUPE_QUALITY"

// mysqlDedupeJoinedInspectionPredicate は、検査の行へ JOIN して大きさの一致を結合条件に書いた、前の版の述語である。
// 比較のためだけに残す。
const mysqlDedupeJoinedInspectionPredicate = `
   AND NOT JSON_CONTAINS(rec.quality_events, JSON_OBJECT('event', 'recording.record-broken'))
   AND EXISTS (
     SELECT 1 FROM media_assets a
     WHERE a.recording_id = rec.id AND a.kind = 'original')
   AND NOT EXISTS (
     SELECT 1
     FROM media_assets a
     JOIN media_asset_inspections i
       ON  i.media_asset_id = a.id
       AND i.content_revision = a.content_revision
       AND i.scanned_size_bytes = a.size_bytes
       AND i.inspector = 'ts'
     JOIN drop_stats d ON d.media_asset_id = a.id
     WHERE a.recording_id = rec.id AND a.kind = 'original'
       AND (d.drops > 0 OR d.errors > 0 OR d.scrambled > 0))`

// mysqlDedupeRowwisePredicate は、抑制元の条件を履歴の行ごとに書いた形である（view を使う）。
// 比較のためだけに残す。履歴の行は候補の数だけ重なるので、同じ録画の副問い合わせを何度も評価する。
const mysqlDedupeRowwisePredicate = `
   AND NOT JSON_CONTAINS(rec.quality_events, JSON_OBJECT('event', 'recording.record-broken'))
   AND EXISTS (
     SELECT 1 FROM media_assets a
     WHERE a.recording_id = rec.id AND a.kind = 'original')
   AND NOT EXISTS (
     SELECT 1
     FROM media_assets a
     JOIN current_ts_scanned_originals s ON s.media_asset_id = a.id
     JOIN drop_stats d ON d.media_asset_id = a.id
     WHERE a.recording_id = rec.id
       AND (d.drops > 0 OR d.errors > 0 OR d.scrambled > 0))`

func TestRulerDedupeQuality_MySQLCost(t *testing.T) {
	t.Parallel()
	if os.Getenv(dedupeQualityBenchEnv) != "1" {
		t.Skipf("set %s=1 to run", dedupeQualityBenchEnv)
	}
	if strings.Count(evaluateDedupeSQL, dedupeSourceQualitySQL) != 1 {
		t.Fatal("evaluateDedupeSQL no longer has exactly one dedupeSourceQualitySQL")
	}
	policies := []struct{ name, sql string }{
		{"状態のみ（変更前）", strings.Replace(evaluateDedupeSQL, dedupeSourceQualitySQL, "", 1)},
		{"既知の欠損を除く（現行）", evaluateDedupeSQL},
		{"既知の欠損を除く（検査を JOIN した前の版）", strings.Replace(evaluateDedupeSQL, dedupeSourceQualitySQL, mysqlDedupeJoinedInspectionPredicate, 1)},
		{"既知の欠損を除く（行ごとに view を引く形）", strings.Replace(evaluateDedupeSQL, dedupeSourceQualitySQL, mysqlDedupeRowwisePredicate, 1)},
	}
	if only := os.Getenv("ROKUBAN_BENCH_POLICY"); only != "" {
		policies = slices.DeleteFunc(policies, func(p struct{ name, sql string }) bool {
			return !strings.Contains(p.name, only) && !strings.Contains(p.name, "変更前")
		})
	}
	shapes := []struct {
		name        string
		sizeSQL     string
		defectEvery int
	}{
		{"大きさ一定・欠損 5%", "188000", 20},
		{"大きさばらばら・欠損 5%", "150000000 + (id * 7919) % 90000000", 20},
		{"大きさばらばら・欠損 33%", "150000000 + (id * 7919) % 90000000", 3},
	}
	for _, shape := range shapes {
		if only := os.Getenv("ROKUBAN_BENCH_SHAPE"); only != "" && !strings.Contains(shape.name, only) {
			continue
		}
		t.Run(shape.name, func(t *testing.T) {
			db := mysqltest.SetupDB(t)
			ctx := t.Context()
			const rules = 50
			const recordings = 73000
			const candidates = 300
			ruleIDs := make([]int64, rules)
			for i := range rules {
				ruleIDs[i] = fixtureID(t, execFixture(t, db, `INSERT INTO rules (name, dedupe_enabled, dedupe_threshold) VALUES (?, TRUE, 0.6)`,
					fmt.Sprintf("cost %d", i)))
			}
			ids, err := json.Marshal(ruleIDs)
			if err != nil {
				t.Fatal(err)
			}
			execFixture(t, db, `SET SESSION cte_max_recursion_depth = 100000`)
			execFixture(t, db, `
 INSERT INTO recordings (rule_id, source, site, network_id, service_id, event_id, service_name, channel_type, channel,
                         title, program_start_at, program_duration_ms, status)
 WITH RECURSIVE seq (g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM seq WHERE g < ?)
 SELECT JSON_EXTRACT(?, CONCAT('$[', g % ?, ']')), 'rule', 'default', ?, ?, 100000 + g, 'dedupe quality', 'GR', '27',
        CONCAT('コスト測定シリーズ', g % ?, ' 第', g DIV ?, '話「サブタイトル', g, '」'),
        TIMESTAMPADD(MINUTE, 30 * g, '2022-01-01 00:00:00'), 1800000,
        CASE WHEN g % 25 = 0 THEN 'failed' ELSE 'finished' END
 FROM seq`, recordings, string(ids), rules, fixtureNetworkID, fixtureServiceID+1, rules, rules)
			execFixture(t, db, `
 INSERT INTO media_assets (recording_id, kind, size_bytes, content_revision)
 SELECT id, 'original', `+shape.sizeSQL+`, 1 FROM recordings WHERE status = 'finished'`)
			execFixture(t, db, `
 INSERT INTO media_asset_inspections (media_asset_id, scanned_size_bytes, content_revision, inspector, inspector_version)
 SELECT id, size_bytes, content_revision, 'ts', 2 FROM media_assets WHERE kind = 'original'`)
			execFixture(t, db, `
 INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled)
 WITH RECURSIVE pids (pid) AS (SELECT 256 UNION ALL SELECT pid + 1 FROM pids WHERE pid < 267)
 SELECT a.id, pid, 100000, CASE WHEN a.id % ? = 0 AND pid = 256 THEN 3 ELSE 0 END, 0, 0
 FROM media_assets a, pids WHERE a.kind = 'original'`, shape.defectEvery)
			execFixture(t, db, `ANALYZE TABLE recordings, media_assets, media_asset_inspections, drop_stats`)
			input := make([]rulerDedupeInput, 0, candidates)
			now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
			for i := range candidates {
				rule := i % rules
				g := recordings - rules + rule + 1
				title := fmt.Sprintf("コスト測定シリーズ%d 第%d話「サブタイトル%d」", g%rules, g/rules, g)
				program := seedReservationProgram(t, db, title, contracttest.ReservationProgramOptions{
					Projection: true, StartAt: now.Add(time.Duration(24+i) * time.Hour)})
				input = append(input, rulerDedupeInput{ProgramID: program.ProgramID, RuleID: ruleIDs[g%rules]})
			}
			payload, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			for _, p := range policies {
				if os.Getenv("ROKUBAN_BENCH_EXPLAIN") == "1" {
					var plan string
					if err := db.QueryRowContext(ctx, "EXPLAIN FORMAT=TREE "+p.sql, string(payload), "default", now).Scan(&plan); err != nil {
						t.Fatalf("explain %s: %v", p.name, err)
					}
					t.Logf("plan %s:\n%s", p.name, plan)
					continue
				}
				var times []float64
				var rows int
				for range 5 {
					started := time.Now()
					r, err := db.QueryContext(ctx, p.sql, string(payload), "default", now)
					if err != nil {
						t.Fatalf("%s: %v", p.name, err)
					}
					rows = 0
					for r.Next() {
						rows++
					}
					if err := r.Err(); err != nil {
						t.Fatalf("%s: %v", p.name, err)
					}
					_ = r.Close()
					times = append(times, float64(time.Since(started).Microseconds())/1000)
				}
				slices.Sort(times)
				t.Logf("shape=%s policy=%s rows=%d median=%.1fms min=%.1fms max=%.1fms",
					shape.name, p.name, rows, times[len(times)/2], times[0], times[len(times)-1])
			}
		})
	}
}
