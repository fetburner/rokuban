-- For the disposable cluster created by run.mjs only. Never deletes data.
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'rokuban_perf'
     OR inet_server_addr() <> '127.0.0.1'::inet
     OR EXISTS (SELECT 1 FROM recordings)
     OR EXISTS (SELECT 1 FROM epg_services)
     OR EXISTS (SELECT 1 FROM reservations) THEN
    RAISE EXCEPTION 'seed requires an empty loopback benchmark database';
  END IF;
END $$;

CREATE TEMP TABLE fixture_clock ON COMMIT DROP AS SELECT :'anchor'::timestamptz AS at;
CREATE TEMP TABLE fixture_media ON COMMIT DROP AS
SELECT * FROM jsonb_to_recordset(:'assets'::jsonb) AS m(variant integer, video bigint, poster bigint, small bigint, xsmall bigint);

CREATE TEMP TABLE fixture_names ON COMMIT DROP AS
SELECT i AS id, format('%s%s', stems[(i-1)%20+1], eras[(i-1)/20+1]) AS name
FROM generate_series(1, 100) AS s(i), (VALUES (
  ARRAY['群青の港','気象の窓','瀬戸内紀行','週末キッチン','小さな鉄道',
        '銀河の旅','花鳥図鑑','商店街だより','犬と珈琲','大河歳時記',
        '深夜ラジオ','風景の記憶','紙ひこうき','夕焼け劇場','新緑の朝',
        '髙原の物語','星座の庭','手仕事探訪','島々の食卓','科学ラボ'],
  ARRAY['春','夏','秋','冬','特集']
)) AS c(stems, eras);

INSERT INTO epg_services (
  site, network_id, service_id, type, logo_id, remote_control_key_id, name, channel_type, channel
)
SELECT 'default', 32736 + (i-1)/3, 1024 + i, 1, 0, (i-1)%12+1, format('放送局 %s', i), 'GR', (12+i)::text
FROM generate_series(1, 48) AS s(i);

-- Current through near-future views have data regardless of the run hour.
-- 48 services × 384 half-hour slots = 18,432 real EPG rows.
INSERT INTO epg_programs (
  site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at,
  name, description, extended, genres
)
SELECT e.site, e.network_id * 10000000000 + e.service_id * 100000::bigint + slot, e.network_id,
       e.service_id, slot, t.start_at, 1800000, t.start_at + interval '30 minutes',
       format('%s 第%s話「雲の向こうへ」', n.name, slot),
       '街の風景と今日の出来事。音楽、天気、暮らしの話題をお届けします。ＣＭの後もお楽しみに。',
       '{"出演":"司会・案内役","番組内容":"山あいを訪ね、人々から四季の暮らしを聞きます。"}'::jsonb,
       jsonb_build_array(jsonb_build_object('lv1', slot%12, 'lv2', 0, 'un1', 0, 'un2', 0))
FROM epg_services e
CROSS JOIN generate_series(1, 384) AS s(slot)
CROSS JOIN fixture_clock
JOIN fixture_names n ON n.id = (slot + e.service_id)%100+1
CROSS JOIN LATERAL (SELECT at + (slot-49) * interval '30 minutes' AS start_at) t;

-- One hundred equally represented automatic series, 100 episodes per series.
INSERT INTO recordings (
  source, site, network_id, service_id, event_id, service_name, channel_type, channel, title, description,
  program_start_at, program_duration_ms, status, started_at, ended_at, genres
)
SELECT 'manual', e.site, e.network_id, e.service_id, 1000+i, e.name, e.channel_type, e.channel,
       format('%s 第%s話 %s', n.name, (i-1)/100+1, CASE WHEN i=1 THEN '計測限定の見つけ方' ELSE '「海辺の便り」' END),
       '選りすぐりの映像を全編でお送りします。再放送・字幕あり。ゲストは街の案内人。',
       at - interval '1 hour' - i * interval '7 minutes', 8_000, 'finished',
       at - interval '1 hour' - i * interval '7 minutes',
       at - interval '1 hour' - i * interval '7 minutes' + interval '8 seconds',
       jsonb_build_array(jsonb_build_object('lv1', i%12, 'lv2', 0, 'un1', 0, 'un2', 0))
FROM generate_series(1, 10000) AS s(i)
CROSS JOIN fixture_clock
JOIN fixture_names n ON n.id = (i-1)%100+1
JOIN epg_services e ON e.service_id = 1025+(i-1)%48
ORDER BY i;

INSERT INTO media_assets (recording_id, kind, profile, size_bytes)
SELECT r.id, v.kind, v.profile, v.size_bytes
FROM recordings r
JOIN fixture_media m ON m.variant = (r.id-1)%16+1
CROSS JOIN LATERAL (VALUES
  ('encoded', 'fixture-1080p', m.video), ('thumbnail', NULL, m.poster), ('thumb_sm', NULL, m.small),
  ('thumb_xs', NULL, m.xsmall)
) v(kind, profile, size_bytes);

INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state)
SELECT a.id, 'perf', CASE a.kind
  WHEN 'encoded' THEN format('encoded/%s.mp4', a.recording_id)
  WHEN 'thumbnail' THEN format('thumbnails/%s.jpg', a.recording_id)
  WHEN 'thumb_sm' THEN format('thumbnails/%s_small.jpg', a.recording_id)
  WHEN 'thumb_xs' THEN format('thumbnails/%s_xsmall.jpg', a.recording_id)
END, a.derived_generation, 'active'
FROM media_assets a;

INSERT INTO media_asset_thumb_sm_sources (media_asset_id, source_generation)
SELECT id, 0 FROM media_assets WHERE kind IN ('thumb_sm', 'thumb_xs');

-- Ensure the home resume hero can load a frame, not only a fallback graphic.
INSERT INTO recording_playback_positions (recording_id, position_ms, updated_at)
SELECT id, 3003, at - id * interval '1 minute' FROM recordings CROSS JOIN fixture_clock WHERE id <= 12;

INSERT INTO recording_watched (recording_id)
SELECT id FROM recordings WHERE id%4 = 0;

CREATE TEMP TABLE fixture_bookings ON COMMIT DROP AS
SELECT p.*, s.name AS service_name, s.channel_type, s.channel
FROM epg_programs p JOIN epg_services s USING (site, network_id, service_id)
CROSS JOIN fixture_clock WHERE start_at >= at + interval '1 hour'
ORDER BY start_at, p.program_id LIMIT 200;

INSERT INTO program_snapshots (
  site, program_id, title, start_at, duration_ms, network_id, service_id, channel_type, channel, event_id, service_name
)
SELECT site, program_id, name, start_at, duration_ms, network_id, service_id, channel_type, channel, event_id, service_name
FROM fixture_bookings;

INSERT INTO program_intents (site, program_id, action)
SELECT site, program_id, 'record' FROM fixture_bookings;

INSERT INTO reservations (site, program_id)
SELECT site, program_id FROM fixture_bookings;

COMMIT;
VACUUM ANALYZE;
