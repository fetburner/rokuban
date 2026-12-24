-- catalog エクスポート / rescue 用（M3-9 / issue #71）。
-- 保護対象はルール・分類ルール・録画・media_assets・media_asset_inspections・drop_stats・drop_positions・意図・上書き（と意図の FK 先
-- program_snapshots）。EPG 射影と schedule/record/tuner_sync は再構築可能なので
-- 含めない（docs/storage.md §8）。

-- ---------------------------------------------------------------------------
-- List（export）
-- ---------------------------------------------------------------------------

-- name: CatalogListRules :many
SELECT * FROM rules ORDER BY id;

-- name: CatalogListLabelRules :many
-- 生成列（value_key / keyword_key）は含めない。復元先で value / keyword から作り直される。
SELECT id, key, value, keyword, priority, created_at, updated_at
FROM label_rules ORDER BY id;

-- name: CatalogListRuleTextMatches :many
SELECT * FROM rule_text_matches ORDER BY rule_id, seq;

-- name: CatalogListRuleServices :many
SELECT * FROM rule_services ORDER BY rule_id, network_id, service_id;

-- name: CatalogListRuleChannelTypes :many
SELECT * FROM rule_channel_types ORDER BY rule_id, channel_type;

-- name: CatalogListRuleGenres :many
SELECT * FROM rule_genres ORDER BY rule_id, genre_lv1;

-- name: CatalogListRuleTimes :many
SELECT * FROM rule_times ORDER BY rule_id, seq;

-- name: CatalogListRuleSites :many
SELECT * FROM rule_sites ORDER BY rule_id, site;

-- 全件。tombstone（deleted_at IS NOT NULL）も含む。
-- name: CatalogListRecordings :many
SELECT * FROM recordings ORDER BY id;

-- recording_processing_policy 衛星表（issue #159）。行が無い録画は未凍結（省略）で
-- 正しい --- rescue 側もこのリストに現れなかった recordings.id には何も書かない
-- ので、「凍結済み」と「未凍結」の区別がそのまま往復する。
-- name: CatalogListRecordingEncodePolicies :many
SELECT recording_id, keep_original, encode_profiles, created_at, updated_at, cm_detect
FROM recording_processing_policy
ORDER BY recording_id;

-- recording_purge_requests 衛星表（旧 recordings.purge_after）。行が無い録画は
-- 「即時削除を要求していない」で正しい --- rescue 側もこのリストに現れなかった
-- recordings.id には何も書かないので、要求の有無がそのまま往復する。
-- name: CatalogListRecordingPurgeRequests :many
SELECT * FROM recording_purge_requests ORDER BY recording_id;

-- Watched markers are durable user facts. Playback positions are transient and omitted.
-- name: CatalogListRecordingWatched :many
SELECT * FROM recording_watched ORDER BY recording_id;

-- 物理パスとコピー状態は指定した置き場の media_asset_copies から読む。
-- name: CatalogListMediaAssets :many
SELECT a.id, a.recording_id, a.kind, a.profile,
       copy.rel_path, a.size_bytes, copy.state, copy.deleted_at,
       copy.created_at, a.updated_at,
       a.derived_generation,
       a.sha256,
       copy.store,
       copy.generation
FROM media_assets a
JOIN media_asset_copies copy
  ON copy.media_asset_id = a.id
 AND copy.store = sqlc.arg('store_name')
ORDER BY a.id;

-- name: CatalogListDropStats :many
SELECT * FROM drop_stats ORDER BY media_asset_id, pid;

-- drop_positions は原本を削除した後も残る不可逆な観測なので、drop_stats と
-- 同じ catalog に含める。elapsed_ms の NULL は sqlc のポインタ型で保つ。
-- name: CatalogListDropPositions :many
SELECT * FROM drop_positions ORDER BY media_asset_id, byte_offset;

-- name: CatalogListMediaAssetTSScans :many
SELECT s.media_asset_id, s.scanned_size_bytes, s.content_revision, s.inspector_version FROM media_asset_inspections s
JOIN media_assets a ON a.id = s.media_asset_id AND a.content_revision = s.content_revision
WHERE s.inspector = 'ts'
ORDER BY s.media_asset_id;

-- アンカーと先頭 PTS は原本を消すと採り直せないので catalog に含める。TS の完了と
-- 同じく、現在の内容のリビジョンの検査がある資産の行だけを出す。
-- name: CatalogListClockAnchors :many
SELECT c.* FROM media_asset_clock_anchors c
JOIN media_assets a ON a.id = c.media_asset_id
JOIN media_asset_inspections s
  ON s.media_asset_id = a.id AND s.content_revision = a.content_revision AND s.inspector = 'ts'
ORDER BY c.media_asset_id;

-- name: CatalogListVideoStarts :many
SELECT v.* FROM media_asset_video_starts v
JOIN media_assets a ON a.id = v.media_asset_id
JOIN media_asset_inspections s
  ON s.media_asset_id = a.id AND s.content_revision = a.content_revision AND s.inspector = 'ts'
ORDER BY v.media_asset_id;

-- 意図・上書きの FK 先。
-- name: CatalogListProgramSnapshots :many
SELECT s.*
FROM program_snapshots s
WHERE EXISTS (
          SELECT 1 FROM program_intents i
          WHERE i.site = s.site AND i.program_id = s.program_id
      )
      OR EXISTS (
          SELECT 1 FROM program_overrides o
          WHERE o.site = s.site AND o.program_id = s.program_id
      )
ORDER BY s.site, s.program_id;

-- name: CatalogListProgramIntents :many
SELECT * FROM program_intents ORDER BY site, program_id;

-- name: CatalogListProgramOverrides :many
SELECT * FROM program_overrides ORDER BY site, program_id;

-- ---------------------------------------------------------------------------
-- Upsert（rescue）。id を保持するため OVERRIDING SYSTEM VALUE を使う。
-- ---------------------------------------------------------------------------

-- name: CatalogUpsertRule :exec
INSERT INTO rules (
    id, name, description, enabled, priority,
    is_free, duration_min_ms, duration_max_ms, period_start_at, period_end_at,
    dedupe_enabled, dedupe_threshold, dedupe_window,
    keep_original, encode_profiles, filename_template, metadata,
    created_at, updated_at
) OVERRIDING SYSTEM VALUE
VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9, $10,
    $11, $12, $13,
    $14, $15, $16, $17,
    $18, $19
)
ON CONFLICT (id) DO UPDATE SET
    name              = EXCLUDED.name,
    description       = EXCLUDED.description,
    enabled           = EXCLUDED.enabled,
    priority          = EXCLUDED.priority,
    is_free           = EXCLUDED.is_free,
    duration_min_ms   = EXCLUDED.duration_min_ms,
    duration_max_ms   = EXCLUDED.duration_max_ms,
    period_start_at   = EXCLUDED.period_start_at,
    period_end_at     = EXCLUDED.period_end_at,
    dedupe_enabled    = EXCLUDED.dedupe_enabled,
    dedupe_threshold  = EXCLUDED.dedupe_threshold,
    dedupe_window     = EXCLUDED.dedupe_window,
    keep_original     = EXCLUDED.keep_original,
    encode_profiles   = EXCLUDED.encode_profiles,
    filename_template = EXCLUDED.filename_template,
    metadata          = EXCLUDED.metadata,
    created_at        = EXCLUDED.created_at,
    updated_at        = EXCLUDED.updated_at;

-- name: CatalogUpsertLabelRule :exec
-- id を保持する（label_rule_hits は id を指すので、rescue 後の再評価と同じ id で
-- 揃える）。value_key / keyword_key は生成列なので INSERT に含めない。
INSERT INTO label_rules (id, key, value, keyword, priority, created_at, updated_at)
OVERRIDING SYSTEM VALUE
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (id) DO UPDATE SET
    key        = EXCLUDED.key,
    value      = EXCLUDED.value,
    keyword    = EXCLUDED.keyword,
    priority   = EXCLUDED.priority,
    created_at = EXCLUDED.created_at,
    updated_at = EXCLUDED.updated_at;

-- name: CatalogDeleteRuleTextMatches :exec
DELETE FROM rule_text_matches WHERE rule_id = $1;

-- name: CatalogDeleteRuleServices :exec
DELETE FROM rule_services WHERE rule_id = $1;

-- name: CatalogDeleteRuleChannelTypes :exec
DELETE FROM rule_channel_types WHERE rule_id = $1;

-- name: CatalogDeleteRuleGenres :exec
DELETE FROM rule_genres WHERE rule_id = $1;

-- name: CatalogDeleteRuleTimes :exec
DELETE FROM rule_times WHERE rule_id = $1;

-- name: CatalogDeleteRuleSites :exec
DELETE FROM rule_sites WHERE rule_id = $1;

-- name: CatalogInsertRuleTextMatch :exec
INSERT INTO rule_text_matches (rule_id, seq, target, mode, value, case_sensitive, negate)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (rule_id, seq) DO UPDATE SET
    target         = EXCLUDED.target,
    mode           = EXCLUDED.mode,
    value          = EXCLUDED.value,
    case_sensitive = EXCLUDED.case_sensitive,
    negate         = EXCLUDED.negate;

-- name: CatalogInsertRuleService :exec
INSERT INTO rule_services (rule_id, network_id, service_id)
VALUES ($1, $2, $3)
ON CONFLICT (rule_id, network_id, service_id) DO NOTHING;

-- name: CatalogInsertRuleChannelType :exec
INSERT INTO rule_channel_types (rule_id, channel_type)
VALUES ($1, $2)
ON CONFLICT (rule_id, channel_type) DO NOTHING;

-- name: CatalogInsertRuleGenre :exec
INSERT INTO rule_genres (rule_id, genre_lv1)
VALUES ($1, $2)
ON CONFLICT (rule_id, genre_lv1) DO NOTHING;

-- name: CatalogInsertRuleTime :exec
INSERT INTO rule_times (rule_id, seq, weekdays, start_sec, end_sec)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (rule_id, seq) DO UPDATE SET
    weekdays  = EXCLUDED.weekdays,
    start_sec = EXCLUDED.start_sec,
    end_sec   = EXCLUDED.end_sec;

-- name: CatalogInsertRuleSite :exec
INSERT INTO rule_sites (rule_id, site)
VALUES ($1, $2)
ON CONFLICT (rule_id, site) DO NOTHING;

-- event_id / service_name は issue #98 で追加。never-scheduled 行
-- （recordings）の識別・表示名に使うので、他のチャンネル識別列と同じく
-- catalog の往復（export/rescue）で失ってはならない。
-- name: CatalogUpsertProgramSnapshot :exec
INSERT INTO program_snapshots (
    site, program_id, title, start_at, duration_ms,
    network_id, service_id, channel_type, channel, event_id, service_name, updated_at
) VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9, $10, $11, $12
)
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
    updated_at   = EXCLUDED.updated_at;

-- name: CatalogUpsertProgramIntent :exec
INSERT INTO program_intents (
    site, program_id, action, created_at, updated_at
) VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (site, program_id) DO UPDATE SET
    action     = EXCLUDED.action,
    created_at = EXCLUDED.created_at,
    updated_at = EXCLUDED.updated_at;

-- name: CatalogUpsertProgramOverride :exec
INSERT INTO program_overrides (
    site, program_id, overrides, created_at, updated_at
) VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (site, program_id) DO UPDATE SET
    overrides  = EXCLUDED.overrides,
    created_at = EXCLUDED.created_at,
    updated_at = EXCLUDED.updated_at;

-- keep_original / encode_profiles は issue #159 で recording_processing_policy
-- 衛星表に切り出されたので、この INSERT には含まれない
-- （CatalogUpsertRecordingEncodePolicy 参照）。
-- name: CatalogUpsertRecording :exec
INSERT INTO recordings (
    id, rule_id, source, site,
    network_id, service_id, event_id, service_name,
    channel_type, channel, title, description,
    extended, genres, is_free,
    program_start_at, program_duration_ms,
    status, started_at, ended_at,
    quality_events, failure_reported,
    deleted_at, superseded_at, purged_at, created_at, updated_at
) OVERRIDING SYSTEM VALUE
VALUES (
    $1, $2, $3, $4,
    $5, $6, $7, $8,
    $9, $10, $11, $12,
    $13, $14, $15,
    $16, $17,
    $18, $19, $20,
    sqlc.arg('quality_events')::jsonb, sqlc.arg('failure_reported'),
    $21, $22, $23, $24, $25
)
ON CONFLICT (id) DO UPDATE SET
    rule_id             = EXCLUDED.rule_id,
    source              = EXCLUDED.source,
    site                = EXCLUDED.site,
    network_id          = EXCLUDED.network_id,
    service_id          = EXCLUDED.service_id,
    event_id            = EXCLUDED.event_id,
    service_name        = EXCLUDED.service_name,
    channel_type        = EXCLUDED.channel_type,
    channel             = EXCLUDED.channel,
    title               = EXCLUDED.title,
    description         = EXCLUDED.description,
    extended            = EXCLUDED.extended,
    genres              = EXCLUDED.genres,
    is_free             = EXCLUDED.is_free,
    program_start_at    = EXCLUDED.program_start_at,
    program_duration_ms = EXCLUDED.program_duration_ms,
    status              = EXCLUDED.status,
    started_at          = EXCLUDED.started_at,
    ended_at            = EXCLUDED.ended_at,
    quality_events      = EXCLUDED.quality_events,
    failure_reported    = EXCLUDED.failure_reported,
    deleted_at          = EXCLUDED.deleted_at,
    -- superseded_at を落とすと、復旧時に superseded 行が live に戻って
    -- recordings_unique_active_event に衝突する（issue #129 症状 2）。
    superseded_at       = EXCLUDED.superseded_at,
    -- purged_at を落とすと、purge 済みの tombstone がごみ箱ビューに再び
    -- 出てしまう（issue #135。ごみ箱一覧（GET /api/recordings?trash=true）は
    -- purged_at IS NULL を要求する）。
    purged_at           = EXCLUDED.purged_at,
    created_at          = EXCLUDED.created_at,
    updated_at          = EXCLUDED.updated_at;

-- recording_processing_policy 衛星表の rescue（issue #159）。凍結 = 行の INSERT
-- という意味論を rescue でも保つ --- doc.RecordingEncodePolicies に載っている
-- （= export 時点で凍結済みだった）録画だけ upsert する。載っていない録画には
-- 何もしない（recordings 側の upsert より後に呼ぶので、行が無い = 未凍結と
-- いう意味論のまま復元される）。
-- name: CatalogUpsertRecordingEncodePolicy :exec
INSERT INTO recording_processing_policy (
    recording_id, keep_original, encode_profiles, created_at, updated_at, cm_detect
) VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (recording_id) DO UPDATE SET
    keep_original   = EXCLUDED.keep_original,
    encode_profiles = EXCLUDED.encode_profiles,
    created_at      = EXCLUDED.created_at,
    updated_at      = EXCLUDED.updated_at,
    cm_detect       = EXCLUDED.cm_detect;

-- recording_purge_requests 衛星表の rescue。要求 = 行の存在という意味論を
-- rescue でも保つ --- doc.RecordingPurgeRequests に載っている録画だけ INSERT し、
-- 載っていない録画には何もしない（**空 DB からの復元では**、行が無い = 要求なし
-- のまま復元される）。rescue は upsert only で DELETE しないので、live DB に対して
-- 実行するとダンプに無い要求行はそのまま残る --- recording_processing_policy と同じ
-- 制約（rescue が上書きするものの粒度は docs/operations/database.md
-- §バックアップ）。rescue は DB を失った後にだけ使う操作なので実装は変えない。
-- name: CatalogUpsertRecordingPurgeRequest :exec
INSERT INTO recording_purge_requests (recording_id, requested_at)
VALUES ($1, $2)
ON CONFLICT (recording_id) DO UPDATE SET
    requested_at = EXCLUDED.requested_at;

-- name: CatalogUpsertRecordingWatched :exec
INSERT INTO recording_watched (recording_id, watched_at)
VALUES ($1, $2)
ON CONFLICT (recording_id) DO UPDATE SET watched_at = EXCLUDED.watched_at;

-- 「この行は現行の世代か」の判定は copy_generation = GREATEST(既存, EXCLUDED) の 1 つで、
-- size_bytes / sha256 はその判定で切り替える（original は copy_generation と世代が 0 で常に真）。
-- name: CatalogUpsertMediaAsset :exec
WITH published AS (
INSERT INTO media_assets (
    id, recording_id, kind, profile, size_bytes,
    created_at, updated_at, derived_generation, sha256
) OVERRIDING SYSTEM VALUE
VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9
)
ON CONFLICT (id) DO UPDATE SET
    content_revision = media_assets.content_revision + 1,
    recording_id = EXCLUDED.recording_id,
    kind         = EXCLUDED.kind,
    profile      = EXCLUDED.profile,
    size_bytes   = CASE WHEN sqlc.arg('copy_generation')::bigint = GREATEST(
        media_assets.derived_generation, EXCLUDED.derived_generation
    ) THEN EXCLUDED.size_bytes ELSE media_assets.size_bytes END,
    created_at   = EXCLUDED.created_at,
    updated_at   = EXCLUDED.updated_at,
    derived_generation = CASE
        WHEN EXCLUDED.kind = 'original' THEN 0
        ELSE GREATEST(media_assets.derived_generation, EXCLUDED.derived_generation)
    END,
    sha256       = CASE WHEN sqlc.arg('copy_generation')::bigint = GREATEST(
        media_assets.derived_generation, EXCLUDED.derived_generation
    ) THEN EXCLUDED.sha256 ELSE media_assets.sha256 END
RETURNING id, kind, content_revision
)
DELETE FROM media_asset_inspections s USING published p
WHERE s.media_asset_id = p.id AND p.kind = 'original' AND p.content_revision > 0;

-- name: CatalogUpsertDropStat :exec
INSERT INTO drop_stats (
    media_asset_id, pid, packets, drops, errors, scrambled, pid_type
) VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (media_asset_id, pid) DO UPDATE SET
    packets   = EXCLUDED.packets,
    drops     = EXCLUDED.drops,
    errors    = EXCLUDED.errors,
    scrambled = EXCLUDED.scrambled,
    pid_type  = EXCLUDED.pid_type;

-- name: CatalogUpsertDropPosition :exec
INSERT INTO drop_positions (
    media_asset_id, byte_offset, pid, elapsed_ms
) VALUES ($1, $2, $3, $4)
ON CONFLICT (media_asset_id, byte_offset) DO UPDATE SET
    pid        = EXCLUDED.pid,
    elapsed_ms = EXCLUDED.elapsed_ms;

-- name: CatalogUpsertClockAnchor :exec
INSERT INTO media_asset_clock_anchors (
    media_asset_id, jst_time, pcr_base, elapsed_ms, pcr_invalid_at_byte
) VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (media_asset_id) DO UPDATE SET
    jst_time            = EXCLUDED.jst_time,
    pcr_base            = EXCLUDED.pcr_base,
    elapsed_ms          = EXCLUDED.elapsed_ms,
    pcr_invalid_at_byte = EXCLUDED.pcr_invalid_at_byte;

-- name: CatalogUpsertVideoStart :exec
INSERT INTO media_asset_video_starts (media_asset_id, start_pts) VALUES ($1, $2)
ON CONFLICT (media_asset_id) DO UPDATE SET start_pts = EXCLUDED.start_pts;

-- IDENTITY 列のシーケンスを max(id) に揃える（再 insert で衝突しないように）。
-- name: CatalogResetRulesIDSeq :exec
SELECT setval(
    pg_get_serial_sequence('rules', 'id'),
    GREATEST(COALESCE((SELECT MAX(id) FROM rules), 1), 1)
);

-- name: CatalogResetLabelRulesIDSeq :exec
SELECT setval(
    pg_get_serial_sequence('label_rules', 'id'),
    GREATEST(COALESCE((SELECT MAX(id) FROM label_rules), 1), 1)
);

-- name: CatalogResetRecordingsIDSeq :exec
SELECT setval(
    pg_get_serial_sequence('recordings', 'id'),
    GREATEST(COALESCE((SELECT MAX(id) FROM recordings), 1), 1)
);

-- name: CatalogResetMediaAssetsIDSeq :exec
SELECT setval(
    pg_get_serial_sequence('media_assets', 'id'),
    GREATEST(COALESCE((SELECT MAX(id) FROM media_assets), 1), 1)
);

-- name: CatalogListRuleImportKeys :many
SELECT * FROM rule_import_keys ORDER BY rule_id;

-- name: CatalogDeleteRuleImportKey :exec
DELETE FROM rule_import_keys WHERE rule_id = $1;
