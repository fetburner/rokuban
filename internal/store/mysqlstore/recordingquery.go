package mysqlstore

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/recordingsql"
)

// RecordingQueries は store.RecordingQuery の MySQL 実装である。
// storeName は読み出す置き場。空なら全置き場の active コピーを見る（API プロセス用）。
type RecordingQueries struct {
	db        *sql.DB
	storeName string
}

var _ store.RecordingQuery = (*RecordingQueries)(nil)

// NewRecordingQueries は録画の読み取りを返す。storeName が空なら全置き場を見る。
func NewRecordingQueries(db *sql.DB, storeName string) *RecordingQueries {
	return &RecordingQueries{db: db, storeName: storeName}
}

// recordingVisibleSQL は録画 API と録画の再生が共有する削除状態の述語（r は recordings の別名）。
const recordingVisibleSQL = `r.deleted_at IS NULL AND r.purged_at IS NULL AND r.superseded_at IS NULL`

// recordingSQL は読み取り SQL を先頭から順に組む。プレースホルダ ? の並びは
// 文字列の並びと同じでなければならないので、引数は書いた位置で arg が積む。
// 文の途中で組んだ断片を後から前に書いてはならない。
type recordingSQL struct {
	storeName string
	text      strings.Builder
	args      []any
}

// w は断片を文の末尾へ書く。断片の中の arg 呼び出しは、評価された順（左から右）で引数に積まれる。
func (q *recordingSQL) w(parts ...string) {
	for _, p := range parts {
		q.text.WriteString(p)
	}
}

// arg は値を引数に積み、プレースホルダを返す。
func (q *recordingSQL) arg(v any) string {
	q.args = append(q.args, v)
	return "?"
}

// storeClause は col が読み出す置き場に一致する述語を返す。置き場が空なら全置き場（TRUE）。
func (q *recordingSQL) storeClause(col string) string {
	if q.storeName == "" {
		return "TRUE"
	}
	return col + " = " + q.arg(q.storeName)
}

// activeCopy は asset（media_assets の別名）に、読み出す置き場の active コピーが 1 つ以上あるかを返す。
func (q *recordingSQL) activeCopy(asset string) string {
	return "EXISTS (SELECT 1 FROM active_media_asset_copies c WHERE c.media_asset_id = " + asset + ".id AND " + q.storeClause("c.store") + ")"
}

// preferredOriginalStore は録画 recording（別名）の原本のうち、読み出す置き場の active コピーを
// 置き場名順で先頭の 1 件だけ返すスカラ副問い合わせ。Postgres の preferred_active_media_asset_copy を写す。
func (q *recordingSQL) preferredOriginalStore(recording string) string {
	return "(SELECT c.store FROM media_assets ao JOIN active_media_asset_copies c ON c.media_asset_id = ao.id" +
		" WHERE ao.recording_id = " + recording + ".id AND ao.kind = 'original' AND " + q.storeClause("c.store") +
		" ORDER BY c.store LIMIT 1)"
}

// inList は値のプレースホルダの並び（"?, ?"）を返す。値は引数に積む。
func inList[T any](q *recordingSQL, values []T) string {
	marks := make([]string, len(values))
	for i, v := range values {
		marks[i] = q.arg(v)
	}
	return strings.Join(marks, ", ")
}

// recordingSQL は recordingsql.Dialect を満たす。録画一覧・単体取得の組み立てと、棚と共有する絞り込みは
// recordingsql が持つ。ここには棚の SQL と、MySQL で意味が違う断片（JSON の集約、置き場の述語、
// キーワードの正規化、JSON 配列の重なり、IN の並び、JSON 列の読み出しと並べ直し）を置く。
var _ recordingsql.Dialect = (*recordingSQL)(nil)

// Arg は値を引数に積み、プレースホルダを返す。
func (q *recordingSQL) Arg(v any) string { return q.arg(v) }

// OriginalJoin は原本を a として結合する。削除途中のコピーも含めて読む（削除済みコピーだけを除く）。
// 読み出す置き場の絞りは storeClause が担う。
func (q *recordingSQL) OriginalJoin() string {
	return `
LEFT JOIN media_assets a ON a.recording_id = r.id AND a.kind = 'original' AND EXISTS (
    SELECT 1 FROM media_asset_copies copy
    WHERE copy.media_asset_id = a.id AND ` + q.storeClause("copy.store") + ` AND copy.state <> 'deleted')`
}

// PlaybackOriginalJoin は空を返す。MySQL はメディアの列（再生の世代と置き場、原本の置き場）を副問い合わせで求める。
func (*recordingSQL) PlaybackOriginalJoin() string { return "" }

// GroupColumns は選択グループ 1 つの SELECT の断片を返す。
func (q *recordingSQL) GroupColumns(g store.RecordingGroups) string {
	return recordingGroupColumns[g](q)
}

// Keyword は col を正規化した値に、正規化した語が部分一致する述語を返す。
func (q *recordingSQL) Keyword(col, value string) string { return keywordClause(q, col, value) }

// GenresOverlap は genre_lv1（JSON 配列）が genres のいずれかを含む述語を返す。
func (q *recordingSQL) GenresOverlap(genres []int16) string {
	levels := make([]string, len(genres))
	for i, lv1 := range genres {
		levels[i] = strconv.Itoa(int(lv1))
	}
	return "JSON_OVERLAPS(r.genre_lv1, CAST(" + q.arg("["+strings.Join(levels, ",")+"]") + " AS JSON))"
}

// InStrings は col が values のいずれかに一致する述語を返す。
func (q *recordingSQL) InStrings(col string, values []string) string {
	return col + " IN (" + inList(q, values) + ")"
}

// InIDs は col が values のいずれかに一致する述語を返す。MySQL は空の IN () を書けないので、空なら FALSE。
func (q *recordingSQL) InIDs(col string, values []int64) string {
	if len(values) == 0 {
		return "FALSE"
	}
	return col + " IN (" + inList(q, values) + ")"
}

// ScanDest は JSON 列を文字列の並びとして読む宛先を、JSON を解く宛先に置き換える。
func (q *recordingSQL) ScanDest(dest any) any {
	if d, ok := dest.(*[]string); ok {
		return &jsonStrings{dest: d}
	}
	return dest
}

// Finish は JSON_ARRAYAGG の要素を Postgres の ORDER BY と同じ順に並べ直す。MySQL の JSON_ARRAYAGG は
// 集約の順を指定できない。
func (q *recordingSQL) Finish(row *store.RecordingQueryRow) error {
	var err error
	if g := row.RecordingMedia; g != nil {
		if g.AvailableEncodedAssets, err = sortedJSONArray(g.AvailableEncodedAssets, profileOf); err != nil {
			return fmt.Errorf("ordering encoded assets: %w", err)
		}
		if g.AvailableEncodedAssets, err = sortAssetKeepRanges(g.AvailableEncodedAssets); err != nil {
			return fmt.Errorf("ordering keep ranges: %w", err)
		}
	}
	if g := row.RecordingEncode; g != nil {
		if g.EncodeAttempts, err = sortedJSONArray(g.EncodeAttempts, profileOf); err != nil {
			return fmt.Errorf("ordering encode attempts: %w", err)
		}
	}
	if g := row.RecordingCM; g != nil {
		if g.CMRanges, err = sortedJSONArray(g.CMRanges, startMsOf); err != nil {
			return fmt.Errorf("ordering cm ranges: %w", err)
		}
	}
	if g := row.RecordingChapters; g != nil {
		if g.ChapterSpans, err = sortedJSONArray(g.ChapterSpans, startMsOf); err != nil {
			return fmt.Errorf("ordering chapter spans: %w", err)
		}
	}
	return nil
}

// jsonStrings は JSON 配列の列を []string に解く。空の配列は nil でなく空の並びにする。
type jsonStrings struct{ dest *[]string }

func (j *jsonStrings) Scan(src any) error {
	var raw []byte
	switch v := src.(type) {
	case []byte:
		raw = v
	case string:
		raw = []byte(v)
	default:
		return fmt.Errorf("decoding encode profiles: unexpected %T", src)
	}
	*j.dest = []string{}
	if err := json.Unmarshal(raw, j.dest); err != nil {
		return fmt.Errorf("decoding encode profiles: %w", err)
	}
	return nil
}

var recordingGroupColumns = map[store.RecordingGroups]func(q *recordingSQL) string{
	store.RecordingGroupDrop: func(*recordingSQL) string {
		return `,
COALESCE(d.packets, 0) AS drop_packets,
COALESCE(d.drops, 0) AS drop_drops,
COALESCE(d.errors, 0) AS drop_errors,
COALESCE(d.scrambled, 0) AS drop_scrambled,
EXISTS (SELECT 1 FROM current_ts_scanned_originals ts
        JOIN media_assets sa ON sa.id = ts.media_asset_id WHERE sa.recording_id = r.id) AS has_measured_drop_summary`
	},
	store.RecordingGroupMedia: func(q *recordingSQL) string {
		return `,
a.size_bytes AS original_size_bytes,
CASE WHEN ` + recordingVisibleSQL + ` THEN COALESCE(
    (SELECT COALESCE(ao.ingest_generation, 0) FROM media_assets ao
     WHERE ao.recording_id = r.id AND ao.kind = 'original' AND ` + q.activeCopy("ao") + `),
    ip.temp_generation) END AS playback_generation,
CASE WHEN ` + recordingVisibleSQL + ` THEN COALESCE(` + q.preferredOriginalStore("r") + `, NULLIF(ip.temp_store, '')) END AS playback_store,
` + q.preferredOriginalStore("r") + ` AS original_store,
COALESCE((SELECT JSON_ARRAYAGG(JSON_OBJECT('profile', e.profile, 'sizeBytes', e.size_bytes,
                                             'keepRanges', (SELECT k.keep_ranges FROM media_asset_cuts k WHERE k.media_asset_id = e.id),
                                             'hasSubtitles', IF(EXISTS (SELECT 1 FROM media_assets st WHERE st.recording_id = e.recording_id
                                                   AND st.kind = 'subtitle' AND st.profile = e.profile AND st.derived_generation = e.derived_generation
                                                   AND ` + q.activeCopy("st") + `), CAST('true' AS JSON), CAST('false' AS JSON))))
    FROM media_assets e
    WHERE e.recording_id = r.id AND e.kind = 'encoded' AND e.profile IS NOT NULL AND ` + q.activeCopy("e") + `
      AND NOT EXISTS (SELECT 1 FROM removed_encoded_assets x WHERE x.asset_id = e.id)), JSON_ARRAY()) AS available_encoded_assets`
	},
	store.RecordingGroupIngest: func(*recordingSQL) string {
		return `,
(SELECT o.size_bytes FROM media_assets o WHERE o.recording_id = r.id AND o.kind = 'original') AS committed_original_size_bytes,
EXISTS (SELECT 1 FROM record_sync rs WHERE rs.recording_id = r.id AND rs.status IN ('recording', 'finished')) AS has_ingestable_record,
EXISTS (SELECT 1 FROM record_sync rs WHERE rs.recording_id = r.id AND rs.status IN ('canceled', 'failed')) AS has_abnormally_ended_record,
ip.written_bytes AS ingest_written_bytes,
ip.expected_bytes AS ingest_expected_bytes,
ip.observed_at AS ingest_observed_at`
	},
	store.RecordingGroupEncode: func(*recordingSQL) string {
		return `,
COALESCE(p.keep_original, 'always') AS keep_original,
COALESCE(p.encode_profiles, JSON_ARRAY()) AS encode_profiles,
(SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('profile', ea.profile, 'state', ea.state)), JSON_ARRAY())
 FROM recording_encode_attempts ea WHERE ea.recording_id = r.id) AS encode_attempts`
	},
	store.RecordingGroupCM: func(*recordingSQL) string {
		return `,
COALESCE(p.cm_detect, FALSE) AS cm_detect,
EXISTS (SELECT 1 FROM recording_cm_detections cd WHERE cd.recording_id = r.id) AS cm_detected,
COALESCE((SELECT cd.cm_ranges FROM recording_cm_detections cd WHERE cd.recording_id = r.id), JSON_ARRAY()) AS cm_ranges,
ca.state AS cm_attempt_state,
ca.stage AS cm_attempt_stage,
ca.error AS cm_attempt_error`
	},
	store.RecordingGroupChapters: func(*recordingSQL) string {
		return `,
EXISTS (SELECT 1 FROM recording_chapter_ownership co WHERE co.recording_id = r.id) AS chapters_owned,
COALESCE((SELECT JSON_ARRAYAGG(JSON_OBJECT('startMs', s.start_ms, 'endMs', s.end_ms,
                                          'label', s.label, 'cut', CAST(IF(s.cut, 'true', 'false') AS JSON)))
          FROM recording_chapter_spans s WHERE s.recording_id = r.id), JSON_ARRAY()) AS chapter_spans`
	},
	store.RecordingGroupSeries: func(*recordingSQL) string {
		return `,
(SELECT rsv.value FROM recording_series rsv WHERE rsv.recording_id = r.id) AS series`
	},
	store.RecordingGroupViewing: func(*recordingSQL) string {
		return `,
pp.position_ms AS resume_position_ms,
pp.updated_at AS resume_position_updated_at,
(SELECT MAX(w.watched_at) FROM recording_watched w
 JOIN recordings event_recording ON event_recording.id = w.recording_id
 WHERE event_recording.network_id = r.network_id
   AND event_recording.service_id = r.service_id
   AND event_recording.program_start_at = r.program_start_at) AS watched_at`
	},
}

// narrowSearchPairs は検索語の正規化（narrowEPGSearchRune）が変える文字の対応。SQL の REPLACE 式と
// 検索語の Go 側の写像を、同じ関数から 1 回だけ作る。
var narrowSearchPairs = buildNarrowSearchPairs()

func buildNarrowSearchPairs() [][2]string {
	var pairs [][2]string
	add := func(from, to rune) {
		for r := from; r <= to; r++ {
			if n := narrowEPGSearchRune(r); n != r {
				pairs = append(pairs, [2]string{string(r), string(n)})
			}
		}
	}
	add('Ａ', 'Ｚ')
	add('ａ', 'ｚ')
	add('０', '９')
	add('\u3000', '\u3000')
	return pairs
}

// normalizeSearchTextSQL は検索語の正規化と同じ写像を col に当て、MySQL の LOWER で小文字にする SQL 式を返す。
// 文字列リテラルは narrowSearchPairs の 1 文字だけで、引用符を含まないので埋め込んでよい。
func normalizeSearchTextSQL(col string) string {
	expr := col
	for _, p := range narrowSearchPairs {
		expr = "REPLACE(" + expr + ", '" + p[0] + "', '" + p[1] + "')"
	}
	return "LOWER(" + expr + ")"
}

// keywordClause は col を正規化した値に、正規化した語が部分一致する述語を返す。
// 語は epgLikeEscaper で LIKE の特殊文字を文字どおりにし、LOWER(?) で小文字にする（compileEPGTextMatch と同じ形）。
func keywordClause(q *recordingSQL, col, value string) string {
	pattern := "%" + epgLikeEscaper.Replace(strings.Map(narrowEPGSearchRune, value)) + "%"
	return normalizeSearchTextSQL(col) + " COLLATE utf8mb4_0900_bin LIKE LOWER(" + q.arg(pattern) + ") ESCAPE '!'"
}

// List は録画の一覧を返す。
func (s *RecordingQueries) List(ctx context.Context, filter store.RecordingFilter, groups store.RecordingGroups) ([]store.RecordingQueryRow, error) {
	q := &recordingSQL{storeName: s.storeName}
	text, projection, err := recordingsql.List(q, filter, groups)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, text, q.args...)
	if err != nil {
		return nil, fmt.Errorf("querying recordings: %w", err)
	}
	defer func() { _ = rows.Close() }()

	result := make([]store.RecordingQueryRow, 0, filter.Limit)
	for rows.Next() {
		fields, err := projection.Scan(rows)
		if err != nil {
			return nil, fmt.Errorf("scanning recording row: %w", err)
		}
		result = append(result, fields)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating recordings: %w", err)
	}
	return result, nil
}

// Get は録画の素の射影を返す。ごみ箱行も含み、purged の tombstone は返さない。
func (s *RecordingQueries) Get(ctx context.Context, recordingID int64, groups store.RecordingGroups) (store.RecordingQueryRow, error) {
	q := &recordingSQL{storeName: s.storeName}
	text, projection := recordingsql.Get(q, recordingID, groups)
	fields, err := projection.Scan(s.db.QueryRowContext(ctx, text, q.args...))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return store.RecordingQueryRow{}, fmt.Errorf("recording %d: %w", recordingID, store.ErrNotFound)
		}
		return store.RecordingQueryRow{}, fmt.Errorf("querying recording %d: %w", recordingID, err)
	}
	return fields, nil
}

// Shelves は実効シリーズごとの棚集計を返す。
//
// 代表は番組開始時刻の新しい順で先頭の 1 件（同時刻なら id の大きい方）。Postgres の array_agg(... ORDER BY)[1] と同じ。
// 未視聴件数は再生可能な録画の放送イベントを、視聴済みの印（絞り込みの外も含む）と突き合わせて数える。
func (s *RecordingQueries) Shelves(ctx context.Context, filter store.RecordingFilter) ([]store.RecordingShelf, error) {
	q := &recordingSQL{storeName: s.storeName}
	q.w(`WITH playable_assets AS (
    SELECT DISTINCT ma.recording_id
    FROM media_assets ma
    WHERE ma.kind IN ('original', 'encoded') AND EXISTS (
        SELECT 1 FROM active_media_asset_copies c WHERE c.media_asset_id = ma.id AND `, q.storeClause("c.store"), `
    )
),
watched_events AS (
    SELECT DISTINCT r.network_id, r.service_id, r.program_start_at
    FROM recordings r
    JOIN recording_watched w ON w.recording_id = r.id
),
live AS (
    SELECT r.id, r.title, r.program_start_at, r.network_id, r.service_id, rs.value,
           pa.recording_id AS playable_recording_id,
           we.network_id AS watched_network_id
    FROM recordings r
    LEFT JOIN playable_assets pa ON pa.recording_id = r.id
    JOIN recording_series rs ON rs.recording_id = r.id
    LEFT JOIN watched_events we
      ON we.network_id = r.network_id
     AND we.service_id = r.service_id
     AND we.program_start_at = r.program_start_at
    WHERE r.deleted_at IS NULL
      AND r.superseded_at IS NULL`)
	for _, clause := range recordingsql.FilterClauses(q, filter) {
		q.w(" AND ", clause)
	}
	q.w(`
),
ranked AS (
    SELECT l.id, l.title, l.program_start_at, l.value,
           ROW_NUMBER() OVER (PARTITION BY l.value ORDER BY l.program_start_at DESC, l.id DESC) AS rn
    FROM live l
),
grouped AS (
    SELECT l.value,
           COUNT(*) AS recording_count,
           COUNT(l.playable_recording_id) AS playable_count,
           COUNT(DISTINCT
               CASE WHEN l.playable_recording_id IS NOT NULL AND l.watched_network_id IS NULL THEN l.network_id END,
               CASE WHEN l.playable_recording_id IS NOT NULL AND l.watched_network_id IS NULL THEN l.service_id END,
               CASE WHEN l.playable_recording_id IS NOT NULL AND l.watched_network_id IS NULL THEN l.program_start_at END
           ) AS unwatched_count,
           MAX(l.program_start_at) AS latest_start_at
    FROM live l
    GROUP BY l.value
)
SELECT g.value, rep.title, g.recording_count, g.playable_count, g.unwatched_count, g.latest_start_at, rep.id
FROM grouped g
JOIN ranked rep ON rep.rn = 1 AND rep.value <=> g.value
ORDER BY g.recording_count DESC, (g.value IS NULL), g.value`)

	rows, err := s.db.QueryContext(ctx, q.text.String(), q.args...)
	if err != nil {
		return nil, fmt.Errorf("listing recording shelves: %w", err)
	}
	defer func() { _ = rows.Close() }()

	result := make([]store.RecordingShelf, 0)
	for rows.Next() {
		var shelf store.RecordingShelf
		if err := rows.Scan(&shelf.Value, &shelf.Title, &shelf.Count, &shelf.PlayableCount,
			&shelf.UnwatchedCount, &shelf.LatestStartAt, &shelf.RepresentativeID); err != nil {
			return nil, fmt.Errorf("scanning recording shelf: %w", err)
		}
		result = append(result, shelf)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating recording shelves: %w", err)
	}
	return result, nil
}

// sortedJSONArray は JSON 配列の要素を key の昇順に並べ直す。同じ key の要素は元の順を保つ。
func sortedJSONArray[K cmp.Ordered](raw json.RawMessage, key func(json.RawMessage) (K, error)) (json.RawMessage, error) {
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, fmt.Errorf("decoding JSON array: %w", err)
	}
	type keyed struct {
		key K
		raw json.RawMessage
	}
	pairs := make([]keyed, len(items))
	for i, item := range items {
		k, err := key(item)
		if err != nil {
			return nil, err
		}
		pairs[i] = keyed{key: k, raw: item}
	}
	slices.SortStableFunc(pairs, func(a, b keyed) int { return cmp.Compare(a.key, b.key) })
	sorted := make([]json.RawMessage, len(pairs))
	for i, p := range pairs {
		sorted[i] = p.raw
	}
	return json.Marshal(sorted)
}

// sortAssetKeepRanges は利用可能な版の keepRanges を startMs の昇順に並べ直す。null の keepRanges は null のまま。
// Postgres の keepRanges は ORDER BY lower(k) で並ぶので、読み手側で同じ順に揃える。
func sortAssetKeepRanges(raw json.RawMessage) (json.RawMessage, error) {
	var assets []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &assets); err != nil {
		return nil, fmt.Errorf("decoding available encoded assets: %w", err)
	}
	for _, asset := range assets {
		ranges := asset["keepRanges"]
		if len(ranges) == 0 || string(ranges) == "null" {
			continue
		}
		sorted, err := sortedJSONArray(ranges, startMsOf)
		if err != nil {
			return nil, fmt.Errorf("ordering keep ranges: %w", err)
		}
		asset["keepRanges"] = sorted
	}
	return json.Marshal(assets)
}

func profileOf(item json.RawMessage) (string, error) {
	var v struct {
		Profile string `json:"profile"`
	}
	err := json.Unmarshal(item, &v)
	return v.Profile, err
}

func startMsOf(item json.RawMessage) (int64, error) {
	var v struct {
		StartMs int64 `json:"startMs"`
	}
	err := json.Unmarshal(item, &v)
	return v.StartMs, err
}
