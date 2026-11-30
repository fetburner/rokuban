-- ListEncodedMeaningEvidence は、プロファイル名が過去に持った「成果物の意味」の
-- 証拠を返す。起動時の検査（internal/encode の CheckEncodeProfileMeaning）が、
-- 今の設定の同名プロファイルと突き合わせる。
--
--   * encoded: 現行世代（derived_generation）の pending 以外の全コピーの rel_path。
--     対象は、現行世代の active なコピーを持つ資産に限る（配置の削除で消えた資産は数えない）。
--     転送先のコピーは UUID 名で、cut の印（`.g{n}`）を運ばない。そこで同じ世代の
--     転送元（削除後は tombstone として残る）の印から、意味を読む。container は拡張子、
--     cut は profile 名の直後の `.g{n}` / `.u{n}` で読む。
--     derived_generation は削除後の再生成でも増えるため、cut の意味判定には使わない。
--     パスの印は rescue（media_asset_cuts を持たない）後も残る。
--   * 作り直し要求の行: rel_path は空文字。api は、押された時点の設定で cut の
--     プロファイルにだけ要求を書く。container は分からない
--
-- 証拠が無い名前は返らない（過去の意味が存在しない）。
--
-- 現行世代の active の条件は、active_media_asset_copies と同じ意味を、EXISTS の中に直接書く。
-- 同じ意味を二重に書くのは、active_media_asset_copies を LATERAL で引いて資産の集合を CTE に
-- してから結ぶ形が、PostgreSQL 18.6 で同じデータの中央値 375 ms（この形は 150 ms）と
-- 遅かったため。active の定義を変えるときは、この条件も一緒に直す。
-- name: ListEncodedMeaningEvidence :many
SELECT DISTINCT a.profile::text AS profile, copy.rel_path::text AS rel_path
FROM media_assets a
JOIN media_asset_copies copy
  ON copy.media_asset_id = a.id
 AND copy.generation = a.derived_generation
 AND copy.state <> 'pending'
WHERE a.kind = 'encoded'
  AND EXISTS (
      SELECT 1 FROM media_asset_copies act
      WHERE act.media_asset_id = a.id
        AND act.state = 'active'
        AND act.generation = a.derived_generation
        AND (sqlc.narg('store_name')::text IS NULL OR act.store = sqlc.narg('store_name')::text))
UNION ALL
SELECT q.profile::text, ''::text
FROM encoded_asset_rebuild_requests q;
