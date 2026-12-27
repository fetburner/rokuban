-- 番組の事実のスナップショット（#27。docs/schema/reservations.md §3.7「program_snapshots」参照）。
--
-- reservations / program_intents / program_overrides に 3 重化していた
-- 「書き込み時点の epg_programs ⋈ epg_services」を 1 表に集約したもの。
-- 目的は 3 表で同一だった: EPG プロジェクションが使い捨てなので、番組が射影から
-- 消えても GC 判定と UI 表示が成立し続けるようにすること
-- （docs/schema.md §3「射影にある間は更新、消えたら凍結」）。
--
-- **値の出所は EPG 射影ただ 1 つ。** 書き手は api（予約・意図・上書きの作成時）と
-- ruler（毎パス）の 2 人だが、両者とも射影から引くので値の権威は割れない。
-- リクエストボディの値を書いてはならない（#27 の決定。移行前の api は title /
-- 開始時刻 / 尺をクライアント申告で受けており、それが GC の比較対象だった）。

-- name: UpsertProgramSnapshot :exec
-- 射影から引いた値で upsert する。「射影にある間は更新」の実装はこの 1 本だけに
-- なる（移行前は ruler が reservations 側だけを更新しており、intents / overrides
-- 側が作成時のまま固まってドリフトしていた --- それが #27 の中身）。
--
-- event_id / service_name は issue #98 で追加。recordNeverScheduled が
-- never_scheduled_events に欠測を書くときの放送イベント識別、および watcher が
-- recordings を作るときの表示名に使う。他のチャンネル識別列と同じく EPG
-- 射影から引き、mirakc の programId 内部構造は割り算しない。
INSERT INTO program_snapshots (
    site, program_id, title, start_at, duration_ms,
    network_id, service_id, channel_type, channel, event_id, service_name
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
ON CONFLICT (site, program_id) DO UPDATE SET
    title        = EXCLUDED.title,
    start_at     = EXCLUDED.start_at,
    duration_ms  = EXCLUDED.duration_ms,
    network_id   = EXCLUDED.network_id,
    service_id   = EXCLUDED.service_id,
    channel_type = EXCLUDED.channel_type,
    channel      = EXCLUDED.channel,
    event_id     = EXCLUDED.event_id,
    service_name = EXCLUDED.service_name,
    updated_at   = now()
WHERE program_snapshots.title        IS DISTINCT FROM EXCLUDED.title
   OR program_snapshots.start_at     IS DISTINCT FROM EXCLUDED.start_at
   OR program_snapshots.duration_ms  IS DISTINCT FROM EXCLUDED.duration_ms
   OR program_snapshots.network_id   IS DISTINCT FROM EXCLUDED.network_id
   OR program_snapshots.service_id   IS DISTINCT FROM EXCLUDED.service_id
   OR program_snapshots.channel_type IS DISTINCT FROM EXCLUDED.channel_type
   OR program_snapshots.channel      IS DISTINCT FROM EXCLUDED.channel
   OR program_snapshots.event_id     IS DISTINCT FROM EXCLUDED.event_id
   OR program_snapshots.service_name IS DISTINCT FROM EXCLUDED.service_name;

-- name: UpsertProgramSnapshotsFromProjection :execrows
-- ruler の毎パス更新。射影に今もある番組のスナップショットを一括で追従させる。
-- 対象を渡された programId に絞るのは、射影全体（数万〜十万行）を毎パス
-- 書き戻さないため。ここに出てこない programId は「射影から消えた」= 凍結。
INSERT INTO program_snapshots (
    site, program_id, title, start_at, duration_ms,
    network_id, service_id, channel_type, channel, event_id, service_name
)
SELECT $1, p.program_id, p.name, p.start_at, p.duration_ms,
       s.network_id, s.service_id, s.channel_type, s.channel, p.event_id, s.name
FROM epg_programs p
JOIN epg_services s
  ON s.site = p.site AND s.network_id = p.network_id AND s.service_id = p.service_id
WHERE p.site = $1 AND p.program_id = ANY(sqlc.arg(program_ids)::bigint[])
ON CONFLICT (site, program_id) DO UPDATE SET
    title        = EXCLUDED.title,
    start_at     = EXCLUDED.start_at,
    duration_ms  = EXCLUDED.duration_ms,
    network_id   = EXCLUDED.network_id,
    service_id   = EXCLUDED.service_id,
    channel_type = EXCLUDED.channel_type,
    channel      = EXCLUDED.channel,
    event_id     = EXCLUDED.event_id,
    service_name = EXCLUDED.service_name,
    updated_at   = now()
WHERE program_snapshots.title        IS DISTINCT FROM EXCLUDED.title
   OR program_snapshots.start_at     IS DISTINCT FROM EXCLUDED.start_at
   OR program_snapshots.duration_ms  IS DISTINCT FROM EXCLUDED.duration_ms
   OR program_snapshots.network_id   IS DISTINCT FROM EXCLUDED.network_id
   OR program_snapshots.service_id   IS DISTINCT FROM EXCLUDED.service_id
   OR program_snapshots.channel_type IS DISTINCT FROM EXCLUDED.channel_type
   OR program_snapshots.channel      IS DISTINCT FROM EXCLUDED.channel
   OR program_snapshots.event_id     IS DISTINCT FROM EXCLUDED.event_id
   OR program_snapshots.service_name IS DISTINCT FROM EXCLUDED.service_name;

-- name: GetProgramSnapshot :one
SELECT * FROM program_snapshots WHERE site = $1 AND program_id = $2;

-- name: LockProgramSnapshot :one
-- 同じ番組の意図・上書きの書き込みを直列化する行ロック。行が無ければ pgx.ErrNoRows。
-- 上書きの PATCH は、このロックを取ってから既存の上書きを読む（先に読むと、別フィールドの
-- 同時 PATCH が互いの値を消す）。
SELECT true AS locked FROM program_snapshots WHERE site = $1 AND program_id = $2 FOR UPDATE;

-- name: DeleteEndedProgramSnapshots :execrows
-- **番組終了後の GC はこの 1 本だけになる。** FK の ON DELETE CASCADE で
-- reservations / program_intents / program_overrides が一緒に落ちる
-- （移行前は 3 本の DELETE がそれぞれ別のスナップショット列を見ており、
-- ドリフトしていたので表ごとに違う時刻で GC していた。#27）。
--
-- **この表から行を消す経路をここ 1 本に限ること**（#27 の決定）。他の場所から
-- 消せるとユーザーの意図を巻き添えにする。特に「参照が 1 つも無いスナップショット
-- 行を掃除する」規則を足してはならない --- 掃除しないなら害はない（この GC が
-- 拾う）が、掃除規則は intent の作成とレースする（ruler の導出削除が並行して
-- 作られた手動予約を消したのと同じ形。#29）。
--
-- 消すのは 1 つの site の行だけにする。止まった ruler のパスは自分の site の行ロックを持つので、
-- 全 site を消すと別の site の GC が待つ。設定から外した site の行は、設定に戻すまで残る。
DELETE FROM program_snapshots
WHERE site = $1
  AND start_at + (duration_ms * interval '1 millisecond') < sqlc.arg(cutoff)::timestamptz;
