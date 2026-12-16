\set ON_ERROR_STOP on
SELECT current_database() = 'rokuban_e20_2563_disposable' AS disposable \gset
\if :disposable
\else
  \echo REFUSING: this benchmark requires its own disposable DB
  SELECT 1/0 AS refuse_non_disposable;
\endif
SET check_function_bodies=off;
\ir ../../internal/db/schema.sql
RESET check_function_bodies;

SET statement_timeout='4min';
SET timezone='UTC';
SET standard_conforming_strings=on;
SET jit=off;
SET max_parallel_workers_per_gather=0;
SET client_min_messages=notice;
SHOW server_version;
SELECT datlocprovider,datcollate,datctype FROM pg_database WHERE datname=current_database();
SHOW shared_buffers;
SHOW full_page_writes;
SHOW wal_compression;
SHOW gin_pending_list_limit;
SHOW autovacuum;
SHOW server_encoding;
SHOW synchronous_commit;
SELECT clock_timestamp() AS experiment_start, stats_reset
FROM pg_stat_database WHERE datname=current_database();
CREATE TEMP TABLE fixture AS SELECT
  CASE n % 5 WHEN 0 THEN 'east' ELSE 'west' END AS site,
  ((n-1)/2+1)::bigint AS scratch_unused,
  n::bigint AS program_id, 32678 AS network_id, 5000+n%41 AS service_id,
  n%65536 AS event_id, timestamptz '2026-01-01 00:00Z' + (n/41) * interval '3 minutes' AS start_at,
  1800000::bigint AS duration_ms,
  timestamptz '2026-01-01 00:30Z' + (n/41) * interval '3 minutes' AS end_at, n%17<>0 AS is_free,
  format('%s %s 第%s回', (ARRAY['ドラマ','旅番組','音楽','スポーツ','ニュース','自然','社会'])[1+n%7],
    (ARRAY['四国','海','密林','食卓','山岳','釣り','手芸','歴史','映画','工房','野鳥'])[1+(n/41)%11],
    1+n%257) AS name,
  CASE WHEN n%29=0 THEN '' ELSE format('%sを訪ねます。%s 今回は%sを紹介します。%s',
    (ARRAY['海辺','山','農村','城','空港','学校','競技場','公園','高原','商店街','島'])[1+n%11],
    substr(md5((n/4)::text),1,12), (ARRAY['小鳥','植物','魚','文化','暮らし','料理','模型','技術'])[1+n%8],
    repeat('詳しい情報をお届けします。',1+n%8)) END AS description,
  jsonb_build_object('概要',CASE WHEN n%997=3 THEN 'ExtendedQzRare' ELSE '放送内容' END) AS extended,
  jsonb_build_array(jsonb_build_object('lv1',n%13,'lv2',0)) AS genres,
  jsonb_build_object('type','video') AS video,
  jsonb_build_array(jsonb_build_object('language','jpn')) AS audios
FROM generate_series(1,135980) AS t(n);
ALTER TABLE fixture DROP COLUMN scratch_unused;
ALTER TABLE fixture ADD PRIMARY KEY (program_id);
UPDATE fixture SET name=CASE program_id%997
  WHEN 1 THEN 'ExactQzMarker Literal%_\ 尾部'
  WHEN 2 THEN 'exactqzmarker LiteralAB 尾部'
  WHEN 3 THEN 'ＥｘａｃｔＱｚＭａｒｋｅｒ Literal%_\ 尾部'
  WHEN 4 THEN '鳥獣戯画 正規表現 尾部'
  ELSE name END,
 description=CASE program_id%991
  WHEN 1 THEN 'ExactDescMarker Literal%_\ 尾部'
  WHEN 2 THEN 'exactdescmarker LiteralAB 尾部'
  WHEN 3 THEN 'ＥｘａｃｔＤｅｓｃＭａｒｋｅｒ Literal%_\ 尾部'
  WHEN 4 THEN '金色夜叉 正規表現 尾部'
  ELSE description END
WHERE program_id%997 IN (1,2,3,4) OR program_id%991 IN (1,2,3,4);

INSERT INTO label_rules(id,key,value,keyword,priority) OVERRIDING SYSTEM VALUE VALUES
  (1,'series','分類棚','ExactQzMarker',30),
  (2,'series','劣後棚','ExactQzMarker',20),
  (3,'series','別の棚','Literal%_\',10);
INSERT INTO label_rules(id,key,value,keyword,priority) OVERRIDING SYSTEM VALUE
 SELECT n,'series','下位棚'||n,'存在しないラベル'||n,0 FROM generate_series(4,50) AS t(n);
ANALYZE label_rules;
CREATE TEMP VIEW seed_columns AS SELECT site,program_id,network_id,service_id,event_id,start_at,
 duration_ms,end_at,is_free,name,description,extended,genres,video,audios FROM fixture ORDER BY program_id;
CREATE PROCEDURE pg_temp.seed() LANGUAGE plpgsql AS $$
BEGIN
  TRUNCATE epg_programs;
  INSERT INTO epg_programs(site,program_id,network_id,service_id,event_id,start_at,
   duration_ms,end_at,is_free,name,description,extended,genres,video,audios)
  SELECT * FROM seed_columns;
END $$;

CREATE PROCEDURE pg_temp.sync_sample(change_text boolean, cycle integer) LANGUAGE plpgsql AS $$
DECLARE s record;
BEGIN
  FOR s IN SELECT * FROM fixture WHERE program_id BETWEEN 1 AND 2400 ORDER BY program_id LOOP
    INSERT INTO epg_programs (
    site, program_id, network_id, service_id, event_id,
    start_at, duration_ms, end_at, is_free,
    name, description, extended, genres, video, audios, observed_at
) VALUES (
    s.site, s.program_id, s.network_id, s.service_id, s.event_id,
    s.start_at, s.duration_ms, s.end_at, s.is_free,
    CASE WHEN change_text THEN s.name || ' 更新' || cycle ELSE s.name END, CASE WHEN change_text THEN s.description || ' 差替え' || cycle ELSE s.description END, s.extended, s.genres, s.video, s.audios, now()
)
ON CONFLICT (site, program_id) DO UPDATE SET
    network_id  = EXCLUDED.network_id,
    service_id  = EXCLUDED.service_id,
    event_id    = EXCLUDED.event_id,
    start_at    = EXCLUDED.start_at,
    duration_ms = EXCLUDED.duration_ms,
    end_at      = EXCLUDED.end_at,
    is_free     = EXCLUDED.is_free,
    name        = EXCLUDED.name,
    description = EXCLUDED.description,
    extended    = EXCLUDED.extended,
    genres      = EXCLUDED.genres,
    video       = EXCLUDED.video,
    audios      = EXCLUDED.audios,
    observed_at = now();
  END LOOP;
END $$;

CREATE TEMP TABLE variants(ord int, name text, omit text);
INSERT INTO variants VALUES
 (1,'all-initial',NULL),
 (2,'no-raw-name','epg_programs_name_idx'),
 (3,'no-norm-desc','epg_programs_description_trgm'),
 (4,'all-middle',NULL),
 (5,'no-raw-desc','epg_programs_description_idx'),
 (6,'no-norm-name','epg_programs_name_trgm'),
 (7,'all-final',NULL);

CREATE TEMP TABLE index_defs AS SELECT indexname, indexdef FROM pg_indexes
 WHERE schemaname = 'public' AND tablename = 'epg_programs'
 AND indexname IN (SELECT omit FROM variants);
DO $$ BEGIN
  IF (SELECT count(*) FROM index_defs) <> 4 THEN RAISE EXCEPTION 'wrong index inventory'; END IF;
END $$;

CREATE TEMP TABLE cases(name text, kind text, predicate text);
INSERT INTO cases VALUES
 ('kw-name-case','search',$q$p.name LIKE ('%' || like_escape('ExactQzMarker') || '%') ESCAPE '\'$q$),
 ('kw-name-norm','search',$q$normalize_search_text(p.name) LIKE ('%' || normalize_search_text(like_escape('ＥｘａｃｔＱｚＭａｒｋｅｒ')) || '%') ESCAPE '\'$q$),
 ('kw-desc-case','search',$q$p.description LIKE ('%' || like_escape('ExactDescMarker') || '%') ESCAPE '\'$q$),
 ('kw-desc-norm','search',$q$normalize_search_text(p.description) LIKE ('%' || normalize_search_text(like_escape('ＥｘａｃｔＤｅｓｃＭａｒｋｅｒ')) || '%') ESCAPE '\'$q$),
 ('regex-name-case','search',$q$p.name ~ '^ExactQzMarker(?= Literal)'$q$),
 ('regex-name-icase','search',$q$p.name ~* '^exactqzmarker(?= literal)'$q$),
 ('regex-desc-case','search',$q$p.description ~ '^ExactDescMarker(?= Literal)'$q$),
 ('regex-desc-icase','search',$q$p.description ~* '^exactdescmarker(?= literal)'$q$),
 ('regex-name-jp','search',$q$p.name ~ '鳥獣戯画.*尾部'$q$),
 ('regex-desc-jp','search',$q$p.description ~ '金色夜叉.*尾部'$q$),
 ('short-common','search',$q$p.name LIKE '%海%'$q$),
 ('not-regex','search',$q$NOT (p.name ~* '^exactqzmarker')$q$),
 ('literal-tested','search',$q$normalize_search_text(p.name) LIKE ('%' || normalize_search_text(like_escape('Literal%_\')) || '%') ESCAPE '\'$q$),
 ('extended-control','search',$q$coalesce(p.extended::text,'') ~ 'ExtendedQzRare'$q$),
 ('ruler-name-raw','ruler',$q$p.name ~* '^exactqzmarker' AND NOT (p.description ~ '金色夜叉')$q$),
 ('ruler-desc-raw','ruler',$q$p.description LIKE ('%' || like_escape('ExactDescMarker') || '%') ESCAPE '\'$q$),
 ('ruler-name-norm','ruler',$q$normalize_search_text(p.name) LIKE ('%' || normalize_search_text(like_escape('ExactQzMarker')) || '%') ESCAPE '\'$q$),
 ('ruler-desc-norm','ruler',$q$normalize_search_text(p.description) LIKE ('%' || normalize_search_text(like_escape('ExactDescMarker')) || '%') ESCAPE '\'$q$),
 ('series-classified','series',$q$WHERE p.value = '分類棚'$q$);
CREATE TEMP VIEW query_shapes AS
 SELECT name, CASE kind
   WHEN 'search' THEN 'SELECT p.site,p.program_id,p.network_id,p.service_id,p.start_at,p.duration_ms,p.name,p.is_free FROM epg_programs p WHERE p.site=ANY(ARRAY[''west'',''east'']) AND '||predicate||' ORDER BY p.program_id,p.site'
   WHEN 'ruler' THEN 'SELECT p.program_id FROM epg_programs p WHERE p.site=ANY(ARRAY[''west'']) AND '||predicate
   WHEN 'series' THEN 'SELECT p.site,p.program_id,p.value FROM epg_program_series p '||predicate
   END AS sql
 FROM cases;
CREATE TEMP TABLE reference(name text PRIMARY KEY, result jsonb);
CREATE TEMP TABLE plans(variant text, name text, repeat_no int, report jsonb);
CREATE TEMP TABLE sync_results(variant text, cycle int, kind text, elapsed_ms numeric, wal_bytes numeric);
CREATE PROCEDURE pg_temp.read_cases(variant text, learn boolean)
LANGUAGE plpgsql AS $$
DECLARE c record; actual jsonb; previous jsonb; explain_result jsonb; n int;
BEGIN
 FOR c IN SELECT name,sql FROM query_shapes ORDER BY name LOOP
   EXECUTE format('SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)), ''[]''::jsonb) FROM (%s) x',c.sql)
       INTO actual;
   IF learn THEN INSERT INTO reference VALUES(c.name,actual);
   ELSE
     SELECT result INTO STRICT previous FROM reference WHERE name=c.name;
     IF actual <> previous THEN RAISE EXCEPTION 'row mismatch: % %', variant,c.name; END IF;
   END IF;
   RAISE NOTICE 'parity % % rows=%',variant,c.name,jsonb_array_length(actual);
   FOR n IN 1..3 LOOP
     EXECUTE 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) '||c.sql INTO explain_result;
     INSERT INTO plans VALUES(variant,c.name,n,explain_result);
   END LOOP;
 END LOOP;
END $$;
CREATE PROCEDURE pg_temp.write_cases(variant text)
LANGUAGE plpgsql AS $$
DECLARE n int; mark pg_lsn; started timestamptz; changed boolean; item text; ms numeric; wal numeric;
BEGIN
 FOR n IN 1..9 LOOP
   -- 1st pass warms up touched heap/index pages post-checkpoint; other passes alternate
   -- changed and unchanged after explicitly accounting for the intervening restore.
   IF n%2=0 THEN
     CALL pg_temp.sync_sample(false,n);  -- restore baseline strings (not measured)
   END IF;
   changed := n%2=1;
   item := CASE WHEN n=1 THEN 'post-checkpoint-changed' WHEN changed THEN 'changed' ELSE 'unchanged' END;
   mark := pg_current_wal_insert_lsn();
   started := clock_timestamp();
   CALL pg_temp.sync_sample(changed,n);
   ms := 1000 * extract(epoch from clock_timestamp()-started);
   wal := pg_wal_lsn_diff(pg_current_wal_insert_lsn(),mark);
   INSERT INTO sync_results VALUES(variant,n,item,ms,wal);
 END LOOP;
END $$;

SELECT cmd
FROM variants v CROSS JOIN LATERAL (VALUES
 (1,CASE WHEN omit IS NOT NULL THEN format('DROP INDEX public.%I',omit) END),
 (2,format('SELECT %L AS variant',v.name)),
 (3,'CALL pg_temp.seed()'),
 (4,'VACUUM (ANALYZE) epg_programs'),
 (5,'SELECT indexrelname,pg_relation_size(indexrelid) AS bytes FROM pg_stat_user_indexes WHERE relname=''epg_programs'' ORDER BY indexrelname'),
 (6,format('CALL pg_temp.read_cases(%L,%s)',v.name,(v.ord=1)::text)),
 (7,'SELECT pg_stat_force_next_flush()'),
 (8,'SELECT indexrelname,idx_scan,last_idx_scan,idx_tup_read FROM pg_stat_user_indexes WHERE relname=''epg_programs'' ORDER BY indexrelname'),
 (9,'CHECKPOINT'),
 (10,format('CALL pg_temp.write_cases(%L)',v.name)),
 (11,'SELECT indexrelname,pg_relation_size(indexrelid) AS bytes_after_sync FROM pg_stat_user_indexes WHERE relname=''epg_programs'' ORDER BY indexrelname'),
 (12,(SELECT indexdef FROM index_defs WHERE indexname=v.omit))
) AS t(step,cmd) WHERE cmd IS NOT NULL ORDER BY v.ord,t.step
\gexec

-- Guard against a degenerate no-match fixture and verify independent width/case semantics.
DO $$
BEGIN
  IF (SELECT jsonb_array_length(result)<100 FROM reference WHERE name='kw-name-case')
     OR (SELECT jsonb_array_length(result)<100 FROM reference WHERE name='kw-desc-case')
  THEN RAISE EXCEPTION 'rare search fixture missed'; END IF;
  IF NOT ((SELECT result @> '[{"program_id":3}]'::jsonb FROM reference WHERE name='kw-name-norm')
      AND (SELECT NOT(result @> '[{"program_id":3}]'::jsonb) FROM reference WHERE name='kw-name-case')
      AND (SELECT result @> '[{"program_id":2}]'::jsonb FROM reference WHERE name='regex-name-icase')
      AND (SELECT NOT(result @> '[{"program_id":3}]'::jsonb) FROM reference WHERE name='regex-name-icase')
      AND (SELECT result @> '[{"program_id":3}]'::jsonb FROM reference WHERE name='kw-desc-norm')
      AND (SELECT NOT(result @> '[{"program_id":3}]'::jsonb) FROM reference WHERE name='kw-desc-case')
      AND (SELECT result @> '[{"program_id":1}]'::jsonb FROM reference WHERE name='literal-tested')
      AND (SELECT NOT(result @> '[{"program_id":2}]'::jsonb) FROM reference WHERE name='literal-tested')
      AND (SELECT result @> '[{"program_id":1,"value":"分類棚"}]'::jsonb FROM reference WHERE name='series-classified')
      AND (SELECT result @> '[{"program_id":3,"value":"分類棚"}]'::jsonb FROM reference WHERE name='series-classified'))
  THEN RAISE EXCEPTION 'fixture did not discriminate width/case/escape/priority'; END IF;
END $$;
SELECT clock_timestamp() AS experiment_end,stats_reset FROM pg_stat_database WHERE datname=current_database();
\copy (SELECT variant,name,repeat_no,(report->0->>'Execution Time')::numeric AS execution_ms,report->0->'Plan'->>'Shared Hit Blocks' AS shared_hit,report->0->'Plan'->>'Shared Read Blocks' AS shared_read,jsonb_path_query_array(report,'$.**."Index Name"') AS index_names,report FROM plans ORDER BY variant,name,repeat_no) TO 'e20-2563-plans.csv' CSV HEADER
\copy (SELECT * FROM sync_results ORDER BY variant,cycle) TO 'e20-2563-sync.csv' CSV HEADER
SELECT variant,name,round(percentile_cont(.5) WITHIN GROUP(ORDER BY (report->0->>'Execution Time')::numeric)::numeric,3) AS median_execution_ms
FROM plans GROUP BY variant,name ORDER BY name,variant;
SELECT variant,kind,count(*),round(percentile_cont(.5) WITHIN GROUP(ORDER BY elapsed_ms)::numeric,3) AS median_ms,
       round(percentile_cont(.5) WITHIN GROUP(ORDER BY wal_bytes)::numeric) AS median_wal_bytes
FROM sync_results GROUP BY variant,kind ORDER BY kind,variant;
