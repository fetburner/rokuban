-- base も返す（issue #104: PatchProgramOverrides が「既存 override + このパッチ +
-- ルールの base」をマージした実効値を検証するために必要）。既存の呼び出し元
-- （internal/watcher, internal/reconciler）は RuleID しか見ていないので
-- 列追加の影響を受けない。
-- name: GetReservationBySiteAndProgramID :one
SELECT rule_id, base FROM reservations
WHERE site = $1 AND program_id = $2;

-- name: CreateManualReservation :one
-- テスト用の直接 INSERT ヘルパー。reservations の実運用上の書き手は
-- ruler の一括 INSERT（internal/store/pgstore/rulerpass.go）で、api はこの表に INSERT を
-- 一切書かない（M3-1、issue #29「導出器が作るキーを宛先にしない」の帰結）。
-- 例外は DELETE のみ: DeleteRule がルール削除と同一 tx で
-- DeleteReservationsByRuleWithoutIntent（rules.sql）を実行する。明示操作は
-- 同期・ブレーカー対象外という既存の線に乗るための例外で、WHERE が
-- program_investments を適用の瞬間に再評価するので #29 の窓は生じない
-- （docs/recording/reservation-model.md §4.4「取消は `PUT .../intent {action:
-- skip}`。api は `reservations` に触れない（M3-1）」に追記した例外）。
--
-- 番組の事実のスナップショット（title / 開始時刻 / 尺 / チャンネル識別）は
-- program_snapshots に抽出された（#27）。FK (site, program_id) REFERENCES
-- program_snapshots があるので、呼び出し側（テストの fixture）はこの
-- INSERT より先に program_snapshots の行を upsert しておくこと。
--
-- reservations.source は持たない（issue #26 で削除）。この予約が「手動」で
-- あることは、program_intents.action='record' の行がそのまま表す。
INSERT INTO reservations (site, program_id)
VALUES ($1, $2)
RETURNING *;

-- 予約とユーザー意図・上書き・番組スナップショットを 1 行に合わせて返す。
-- action は program_intents、overrides は program_overrides（M2-4 で分離）
-- にあり、予約が存在しても意図・上書きのどちらかしかない（あるいはどちらも
-- 無い）ことがあるので両方 LEFT JOIN する。番組スナップショットは FK が
-- あるので必ず存在する（INNER JOIN）。
--
-- never_recorded は orphaned_at の代わりに読むたび導出する列
-- （不変条件 9）。放送イベントと snapshot の開始時刻で
-- never_scheduled_events 表を引き、欠測行があり、かつそのイベントに
-- 本物の recordings 行が 1 つも無いときだけ true。
--
-- recordings の照合は live 限定にしない --- 限定すると、後から本物の record が
-- 来たときに never-scheduled 擬似行を永久に supersede してしまい、ごみ箱操作後も
-- orphaned に戻らなくなる。同じ意味を `NOT EXISTS(recordings)` で保つ（#59
-- 「録れたのに orphaned のまま」の再発を防ぐ）。同期除外は
-- recordings の有無を見ず、一度欠測と書いた放送イベントと
-- snapshot 開始時刻の組を対象に戻さない。表示とは意図的に別の述語である。
--
-- 宛先は (site, program_id)（issue #99）。書き込み側
-- （program_intents / program_overrides、issue #29）は既にこのキーに寄っており、
-- reservations 自体もこの複合キーを主キーとして持つ。予約行が ruler の導出削除・
-- 再実体化を跨いでも、このキーは変わらない（#53 が mirakc の tag を
-- program:{programId} に変えたのと同じ論法）。
-- name: GetReservationFullBySiteAndProgramID :one
SELECT sqlc.embed(r), sqlc.embed(s), i.action AS intent_action, o.overrides AS overrides,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded,
       -- 実効シリーズ（docs/data/series.md §予約一覧の実効シリーズ）。予約の (site, program_id) で
       -- EPG の 1 行を主キーで引き、勝者の関数はその行に 1 回だけ呼ぶ。
       -- OFFSET 0 は、副問い合わせを結合へ引き上げさせないために置く。外すと EPG の全行を
       -- Seq Scan するハッシュ結合になる（135,980 行で確かめた。
       -- TestReservationSeries_PlanAndHTTPBenchmark が読む行数で検査する）。
       -- 値は label_rules を主キーで引いて読む。sqlc は関数が返す表の列を解決できず、
       -- m.value_key と書くと生成が「column "value_key" does not exist」で落ちる。
       COALESCE(CAST(lr.value_key AS text), p.series_key) AS series
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
LEFT JOIN LATERAL (
    SELECT e.series_key, e.name
    FROM epg_programs e
    WHERE e.site = r.site AND e.program_id = r.program_id
    OFFSET 0
) p ON true
LEFT JOIN LATERAL public.label_rule_match(p.name) m ON true
LEFT JOIN label_rules lr ON lr.id = m.id
WHERE r.site = $1 AND r.program_id = $2;

-- never_recorded は GetReservationFullBySiteAndProgramID と同じ導出（コメント参照）。
--
-- GET /api/reservations は全サイトを返す（issue #184 M4-12。api は不変条件 1 に
-- より site に束縛されないため、site 絞り込みは持たない）。並び順は site をまず
-- 揃えて start_at にする --- site 単体の ORDER BY start_at だと複数サイトの行が
-- 入り交じり、同一サイト内の時系列を読み取りにくい。
-- name: ListReservationsFull :many
SELECT sqlc.embed(r), sqlc.embed(s), i.action AS intent_action, o.overrides AS overrides,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded,
       -- 実効シリーズ（docs/data/series.md §予約一覧の実効シリーズ）。予約の (site, program_id) で
       -- EPG の 1 行を主キーで引き、勝者の関数はその行に 1 回だけ呼ぶ。
       -- OFFSET 0 は、副問い合わせを結合へ引き上げさせないために置く。外すと EPG の全行を
       -- Seq Scan するハッシュ結合になる（135,980 行で確かめた。
       -- TestReservationSeries_PlanAndHTTPBenchmark が読む行数で検査する）。
       -- 値は label_rules を主キーで引いて読む。sqlc は関数が返す表の列を解決できず、
       -- m.value_key と書くと生成が「column "value_key" does not exist」で落ちる。
       COALESCE(CAST(lr.value_key AS text), p.series_key) AS series
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
LEFT JOIN LATERAL (
    SELECT e.series_key, e.name
    FROM epg_programs e
    WHERE e.site = r.site AND e.program_id = r.program_id
    OFFSET 0
) p ON true
LEFT JOIN LATERAL public.label_rule_match(p.name) m ON true
LEFT JOIN label_rules lr ON lr.id = m.id
ORDER BY r.site, s.start_at;

-- 予約画面の詳細ページは時刻・site・program ID で全体を並べる。time 版は
-- EPG/分類ルールに触らず、日付表示の初回取得でシリーズ分類をしない。
-- name: ListReservationsPageTimeFirst :many
SELECT sqlc.embed(r), sqlc.embed(s), i.action AS intent_action, o.overrides AS overrides,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded,
       NULL::text AS series
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
ORDER BY s.start_at, r.site, r.program_id
LIMIT $1;

-- name: ListReservationsPageTimeAfter :many
SELECT sqlc.embed(r), sqlc.embed(s), i.action AS intent_action, o.overrides AS overrides,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded,
       NULL::text AS series
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
WHERE (s.start_at, r.site, r.program_id) > ($1::timestamptz, $2::text, $3::bigint)
ORDER BY s.start_at, r.site, r.program_id
LIMIT $4;

-- Series continuations classify only the loaded rows. The initial page reuses the
-- classified member index built for the first-page summary.
-- name: ListReservationsPageSeriesAfter :many
WITH page AS MATERIALIZED (
    SELECT r.site, r.program_id, s.start_at
    FROM reservations r
    JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
    WHERE (s.start_at, r.site, r.program_id) > ($1::timestamptz, $2::text, $3::bigint)
    ORDER BY s.start_at, r.site, r.program_id
    LIMIT $4
)
SELECT sqlc.embed(r), sqlc.embed(s), i.action AS intent_action, o.overrides AS overrides,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded,
       COALESCE(CAST(lr.value_key AS text), p.series_key) AS series
FROM page pg
JOIN reservations r ON r.site = pg.site AND r.program_id = pg.program_id
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
LEFT JOIN LATERAL (
    SELECT e.series_key, e.name
    FROM epg_programs e
    WHERE e.site = r.site AND e.program_id = r.program_id
    OFFSET 0
) p ON true
LEFT JOIN LATERAL public.label_rule_match(p.name) m ON true
LEFT JOIN label_rules lr ON lr.id = m.id
ORDER BY pg.start_at, pg.site, pg.program_id;

-- The compact revision index intentionally does not run label_rule_match. In series mode
-- it returns each reserved EPG input plus the current rule rows; the shared Go hasher uses
-- those inputs to invalidate cursors without reclassifying every reservation.
-- name: ListReservationsPageRevisionTime :many
SELECT r.site, r.program_id, r.rule_id, r.updated_at AS reservation_updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, r.base,
       s.title, s.start_at, s.duration_ms, s.channel_type, s.service_name,
       s.updated_at AS snapshot_updated_at,
       i.action AS intent_action, i.updated_at AS intent_updated_at,
       o.overrides AS overrides, o.updated_at AS overrides_updated_at,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
ORDER BY s.start_at, r.site, r.program_id;

-- name: ListReservationsPageIndexTime :many
SELECT r.site, r.program_id, r.rule_id, r.updated_at AS reservation_updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, r.base,
       s.title, s.start_at, s.duration_ms, s.channel_type, s.service_name,
       s.updated_at AS snapshot_updated_at,
       i.action AS intent_action, i.updated_at AS intent_updated_at,
       o.overrides AS overrides, o.updated_at AS overrides_updated_at,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
ORDER BY s.start_at, r.site, r.program_id;

-- name: ListReservationsPageRevisionSeries :many
SELECT r.site, r.program_id, r.rule_id, r.updated_at AS reservation_updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, r.base,
       s.title, s.start_at, s.duration_ms, s.channel_type, s.service_name,
       s.updated_at AS snapshot_updated_at,
       i.action AS intent_action, i.updated_at AS intent_updated_at,
       o.overrides AS overrides, o.updated_at AS overrides_updated_at,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded,
       COALESCE(p.name, '') AS epg_name, p.series_key AS epg_series_key
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
LEFT JOIN LATERAL (
    SELECT e.name, e.series_key
    FROM epg_programs e
    WHERE e.site = r.site AND e.program_id = r.program_id
    OFFSET 0
) p ON true
ORDER BY s.start_at, r.site, r.program_id;

-- The initial series summary adds the effective value to the same compact input
-- index. Continuations use RevisionSeries above and do not re-run classification.
-- name: ListReservationsPageIndexSeries :many
SELECT r.site, r.program_id, r.rule_id, r.updated_at AS reservation_updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, r.base,
       s.title, s.start_at, s.duration_ms, s.channel_type, s.service_name,
       s.updated_at AS snapshot_updated_at,
       i.action AS intent_action, i.updated_at AS intent_updated_at,
       o.overrides AS overrides, o.updated_at AS overrides_updated_at,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded,
       COALESCE(p.name, '') AS epg_name, p.series_key AS epg_series_key,
       COALESCE(CAST(lr.value_key AS text), p.series_key) AS series
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
LEFT JOIN LATERAL (
    SELECT e.name, e.series_key
    FROM epg_programs e
    WHERE e.site = r.site AND e.program_id = r.program_id
    OFFSET 0
) p ON true
LEFT JOIN LATERAL public.label_rule_match(p.name) m ON true
LEFT JOIN label_rules lr ON lr.id = m.id
ORDER BY s.start_at, r.site, r.program_id;

-- name: ListReservationPageRuleVersions :many
SELECT id, key, value, keyword, priority, value_key, keyword_key, updated_at
FROM label_rules
ORDER BY id;

-- 同期対象の「候補」を返すクエリ（issue #54）。
--
-- **除外条件は issue #98 で orphaned_at IS NULL から書き換えた。**
-- reconciler.markOrphaned が書いていた不可逆な観測（「番組終了後に schedule が
-- 観測されなかった」）は、#98 の決定で recordings の試行行（status='failed' +
-- quality_events に recording.never-scheduled）に移設され、orphaned_at 列
-- 自体が無くなった。
--
-- 除外条件を「その放送イベントに既に never-scheduled の recordings 行がある」に
-- 置き換える。never-scheduled という特定の quality_events マーカーだけを
-- 見て、status='failed' の行全般では絞らないのが要点 ---
-- handleRecordingFailed（internal/watcher）が作る「録画開始後に mirakc が
-- 失敗を報告した」failed 行まで含めて除外すると、mirakc が schedule を
-- 消した後にレコンサイラが再作成を試みる既存の再試行経路（#98 とは無関係の
-- 挙動）を壊してしまう。never-scheduled は「番組終了かつ schedule 非観測」
-- でしか作られない一方向の事実なので、これだけを除外条件にすれば
-- 再試行経路には触れない。
--
-- 「番組が既に終了しているか」で直接絞らない（now() との比較にしない）
-- 理由: reconciler.programEnded が実際の POST/文言判定を毎パス評価し直す
-- ので、ここでの事前絞り込みは効率のためだけに存在してよい。だが
-- now() 比較を SQL に持ち込むと、固定時刻を使うテストが経過時間に依存する。
-- never_scheduled_events 表の行という「reconciler 自身が過去に書いた事実」を
-- 条件にすれば、テスト時刻に依存しない（reconciler が実際に欠測行を作らない
-- 限り除外されない）。
--
-- このクエリは同期判定前の候補を返す。名前が「同期可能な予約を返す」と約束すると、
-- 呼び出し側が effective.skip（base + overrides + program_intents.action の合成）を
-- 適用し忘れるため、最終判定は reservation.EvaluateSyncCandidates に集約する。
--
-- 番組の開始時刻・尺（reconciler の開始遅延検出に使う）は program_snapshots に
-- 移設された（#27）ので JOIN する。FK があるので必ず存在する。
--
-- 欠測除外は、放送イベントと snapshot の開始時刻で
-- never_scheduled_events 表を引く NOT EXISTS。
-- overlaps.sql の ListOverlappingReservations / capacity.sql の
-- ListCapacityDemand と全く同じ述語を使う。表示用の never_recorded
-- （このファイルの GetReservationFull 等）は、本物の recordings 行が
-- 無いことも条件にする別の述語である。同期除外は recordings の
-- 有無を見ず、一度欠測と判定された放送イベントと snapshot 開始時刻の
-- 組を、本物の record が後から来ても対象に戻さない。
-- name: ListReservationsForSyncEvaluation :many
SELECT sqlc.embed(r), sqlc.embed(s), i.action AS intent_action, o.overrides AS overrides
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
WHERE r.site = $1
  AND NOT EXISTS (
      SELECT 1 FROM never_scheduled_events nse
      -- 宛先のキーは、放送イベントと snapshot の
      -- 開始時刻である。reservations 行は使わない。
      -- reservations は snapshot の GC 時に
      -- ON DELETE CASCADE で消えるが、欠測行は
      -- 同時には消えない。欠測表は snapshot に FK を
      -- 持たず、放送地平を超えた観測は別の GC で刈る。
      -- reservations 行を使うと GC 後に欠測行が無いと
      -- 誤認され、終了済み予約が毎パス desired に戻る。
      -- 導出器が作るキーを宛先にしない
      -- （不変条件 9 の identity）。
      WHERE nse.site = r.site
        AND nse.network_id = s.network_id
        AND nse.service_id = s.service_id
        AND nse.event_id = s.event_id
        AND nse.program_start_at = s.start_at
  )
ORDER BY s.start_at;

-- 「番組終了時点で schedule が一度も観測されなかった」欠測を記録する
-- （issue #318。旧 CreateNeverScheduledRecording を置き換える）。書き手は
-- reconciler.recordNeverScheduled だけ。行の存在＝欠測なので、
-- 宛先は放送イベントと番組開始時刻の組を主キーにする。
-- (site, network_id, service_id, event_id, program_start_at)
--
-- 書き込み条件は「その放送イベントに生きている recordings 行が無いこと」。
-- live の定義は recordings_unique_active_event の部分述語と同じ
--（deleted_at IS NULL AND superseded_at IS NULL）で、本物の record が先にあれば
-- 欠測を書かない。ON CONFLICT DO NOTHING は前パスで既に書いた欠測、または
-- 他パスとの競合で 2 行目を作らない（不変条件 5: レベルトリガー）。
-- :execrows で実際に INSERT できたか（1）条件不成立/既存か（0）を呼び出し側が
-- 区別できる。
-- name: CreateNeverScheduledEvent :execrows
INSERT INTO never_scheduled_events (site, network_id, service_id, event_id, program_start_at)
SELECT sqlc.arg('site'), sqlc.arg('network_id'), sqlc.arg('service_id'), sqlc.arg('event_id'), sqlc.arg('program_start_at')
WHERE NOT EXISTS (
    SELECT 1 FROM recordings rec
    WHERE rec.site = sqlc.arg('site')
      AND rec.network_id = sqlc.arg('network_id')
      AND rec.service_id = sqlc.arg('service_id')
      AND rec.event_id = sqlc.arg('event_id')
      AND rec.deleted_at IS NULL
      AND rec.superseded_at IS NULL
)
ON CONFLICT (site, network_id, service_id, event_id, program_start_at) DO NOTHING;

-- EPG の放送地平を十分に超えた欠測観測を刈る。program_snapshots への FK を
-- 持たないため、番組スナップショットの GC とは別に寿命を管理する。
-- name: DeleteStaleNeverScheduledEvents :execrows
DELETE FROM never_scheduled_events
WHERE observed_at < now() - sqlc.arg('horizon')::interval;

-- 番組終了後の GC は DeleteEndedProgramSnapshots（internal/db/queries/program_snapshots.sql）
-- 1 本に集約された（#27）。reservations は program_snapshots への FK が
-- ON DELETE CASCADE なので、program_snapshots 側の行が消えれば一緒に落ちる
-- （orphaned かどうかを問わない。recordings.reservation_id はこの GC が書かれた
-- 当時 ON DELETE SET NULL だった --- issue #158 で列自体を削除済みだが、
-- 録画履歴（recordings/media_assets）が reservations の削除の影響を受けない
-- という結論は変わらない）。
-- 個別の DeleteEndedReservations は撤去した。
