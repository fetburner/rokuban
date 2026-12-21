// Package recordingsql は、録画の一覧・単体取得・棚の SQL のうち、方言によらず同じ理由で変わる部分を
// 1 か所に置く。取得グループと JOIN の対応、列と Scan の順序、絞り込み・カーソル・並びの組み立てがそれに当たる。
// 棚の SQL 全体は各ストアが組み、ここと共有するのは絞り込み（FilterClauses）だけである。
//
// 方言ごとに意味が違う断片（JSON の集約、範囲型、置き場の述語、キーワードの正規化、配列の重なり、
// IN の書き方）は Dialect が返す。共通化は同じ理由で変わる範囲に限る。見た目が同じでも照合順序・
// JSON・NULL の扱いが違う断片を、無理に 1 つにしない。
//
// 値は方言の Arg がドライバのプレースホルダに束縛する。SQL の文字列に値を埋め込まない。
// 埋め込むと PostgreSQL の文が値ごとに変わり、計画と文の再利用が効かなくなる。
//
// このパッケージはドライバ（pgx・database/sql）を import しない。Scan は Scanner を通す。
package recordingsql

import (
	"fmt"
	"strings"

	"github.com/fetburner/rokuban/internal/store"
)

// Dialect は方言ごとに違う断片を返す。呼び出し側は、文 1 本ごとに Dialect の値を作る。この値は
// Arg が積んだ引数を持ち、呼び出し側が文を組んだあとに読んで文を実行する。Projection が
// Dialect を持ち続けるので、実行後に行を読むときも ScanDest と Finish が呼ばれる。
//
// 断片の中で Arg を呼ぶ順が引数の順になる。共通の組み立ては断片を書く順に呼ぶので、
// 方言は呼ばれた順に引数を積めばよい。
type Dialect interface {
	// Arg は値を引数に積み、プレースホルダを返す。
	Arg(v any) string
	// OriginalJoin は原本（削除途中のコピーを含む）を a として結合する LEFT JOIN。置き場の述語が方言で違う。
	OriginalJoin() string
	// PlaybackOriginalJoin は、再生が読む原本（active なコピーがあるもの）と、そのコピーのうち置き場名順で
	// 先頭の 1 件を po として結合する LEFT JOIN。原本は録画 1 件に高々 1 つなので、高々 1 行を返す。
	// 方言がメディアの列を副問い合わせで求め、この JOIN を使わないなら空を返す。
	PlaybackOriginalJoin() string
	// GroupColumns は選択グループ 1 つの SELECT の断片を返す。先頭はカンマで、列の並びは Scan の宛先と同じ。
	GroupColumns(g store.RecordingGroups) string
	// Keyword は col を正規化した値に、正規化した語 value が部分一致する述語を返す。
	Keyword(col, value string) string
	// GenresOverlap は r.genre_lv1 が genres のいずれかを含む述語を返す。genres は空でない。
	GenresOverlap(genres []int16) string
	// InStrings は col が values のいずれかに一致する述語を返す。values は空でない。
	InStrings(col string, values []string) string
	// InIDs は col が values のいずれかに一致する述語を返す。values が空なら偽になる。
	InIDs(col string, values []int64) string
	// ScanDest は Scan の宛先を方言のドライバが読める形に置き換える。置き換えなければ dest を返す。
	ScanDest(dest any) any
	// Finish は Scan の後に、行の値を方言によらない形にそろえる（配列の並びなど）。
	Finish(row *store.RecordingQueryRow) error
}

// Scanner は 1 行を読むドライバの行（pgx.Row、*sql.Row、*sql.Rows など）。
type Scanner interface {
	Scan(dest ...any) error
}

// Join は FROM recordings r に足す LEFT JOIN の集合。
type Join uint8

const (
	JoinOriginal Join = 1 << iota
	JoinPolicy
	JoinCMAttempt
	JoinIngestProgress
	JoinPlaybackPosition
	JoinDropStats
	JoinPlaybackOriginal
)

// joinClauses は JOIN の断片を書く順に並べる。どの JOIN も r 1 行に高々 1 行を返す
// （主キー、または集計）ので、選んだ JOIN の組によらず結果の行数は増えない。
var joinClauses = []struct {
	join Join
	sql  func(d Dialect) string
}{
	{JoinOriginal, Dialect.OriginalJoin},
	{JoinPolicy, func(Dialect) string {
		return `
LEFT JOIN recording_processing_policy p ON p.recording_id = r.id`
	}},
	{JoinCMAttempt, func(Dialect) string {
		// 方針変更より前の試行は reconcile が削除するまで残ることがある。
		// 現在の世代の試行だけを view 越しに射影する。
		return `
LEFT JOIN current_cm_attempts ca ON ca.recording_id = r.id`
	}},
	{JoinIngestProgress, func(Dialect) string {
		return `
LEFT JOIN recording_ingest_progress ip ON ip.recording_id = r.id`
	}},
	{JoinPlaybackOriginal, Dialect.PlaybackOriginalJoin},
	{JoinPlaybackPosition, func(Dialect) string {
		return `
LEFT JOIN recording_playback_positions pp ON pp.recording_id = r.id`
	}},
	{JoinDropStats, func(Dialect) string {
		return `
LEFT JOIN LATERAL (
    SELECT sum(ds.packets) AS packets, sum(ds.drops) AS drops,
           sum(ds.errors) AS errors, sum(ds.scrambled) AS scrambled
    FROM drop_stats ds
    JOIN media_assets da ON da.id = ds.media_asset_id
    WHERE da.recording_id = r.id AND da.kind = 'original'
) d ON true`
	}},
}

// baseColumns は基本情報（store.RecordingBase）の列。recordings の列だけで JOIN を要らない。
// 列名を明示する（r.* にしない）のは、この並びが Scan の順序をそのまま決めるため。
const baseColumns = `
    r.id, r.site, r.rule_id, r.source, r.service_name, r.channel_type, r.channel,
    r.network_id, r.service_id, r.event_id, r.title, r.description,
    r.program_start_at, r.program_duration_ms, r.status,
    r.started_at, r.ended_at, r.quality_events, r.deleted_at, r.created_at,
    r.series_key`

func scanBase(row *store.RecordingQueryRow) []any {
	b := &row.RecordingBase
	return []any{
		&b.ID, &b.Site, &b.RuleID, &b.Source, &b.ServiceName, &b.ChannelType, &b.Channel,
		&b.NetworkID, &b.ServiceID, &b.EventID, &b.Title, &b.Description,
		&b.ProgramStartAt, &b.ProgramDurationMs, &b.Status,
		&b.StartedAt, &b.EndedAt, &b.QualityEvents, &b.DeletedAt, &b.CreatedAt,
		&b.SeriesKey,
	}
}

// groupDef は選択グループ 1 つの、要る JOIN と Scan の宛先である。SELECT の断片は方言の
// GroupColumns が返し、列の並びはここの宛先の並びに合わせる。scan は行にグループの値を割り当てる。
type groupDef struct {
	group store.RecordingGroups
	joins Join
	scan  func(row *store.RecordingQueryRow) []any
}

// groupDefs は選択グループを書く順に並べる。選んだグループだけをこの順で連結するので、
// 列と Scan の順序は組合せによらず揃う。
var groupDefs = []groupDef{
	{store.RecordingGroupDrop, JoinDropStats, func(row *store.RecordingQueryRow) []any {
		g := &store.RecordingDrop{}
		row.RecordingDrop = g
		return []any{&g.DropPackets, &g.DropDrops, &g.DropErrors, &g.DropScrambled, &g.HasMeasuredDropSummary}
	}},
	{store.RecordingGroupMedia, JoinOriginal | JoinIngestProgress | JoinPlaybackOriginal, func(row *store.RecordingQueryRow) []any {
		g := &store.RecordingMedia{}
		row.RecordingMedia = g
		return []any{&g.OriginalSizeBytes, &g.PlaybackGeneration, &g.PlaybackStore, &g.OriginalStore, &g.AvailableEncodedAssets}
	}},
	{store.RecordingGroupIngest, JoinIngestProgress, func(row *store.RecordingQueryRow) []any {
		g := &store.RecordingIngest{}
		row.RecordingIngest = g
		return []any{&g.CommittedOriginalSizeBytes, &g.HasIngestableRecord, &g.HasAbnormallyEndedRecord,
			&g.IngestWrittenBytes, &g.IngestExpectedBytes, &g.IngestObservedAt}
	}},
	{store.RecordingGroupEncode, JoinPolicy, func(row *store.RecordingQueryRow) []any {
		g := &store.RecordingEncode{}
		row.RecordingEncode = g
		return []any{&g.KeepOriginal, &g.EncodeProfiles, &g.EncodeAttempts}
	}},
	{store.RecordingGroupCM, JoinPolicy | JoinCMAttempt, func(row *store.RecordingQueryRow) []any {
		g := &store.RecordingCM{}
		row.RecordingCM = g
		return []any{&g.CMDetect, &g.CMDetected, &g.CMRanges, &g.CMAttemptState, &g.CMAttemptStage, &g.CMAttemptError}
	}},
	{store.RecordingGroupChapters, 0, func(row *store.RecordingQueryRow) []any {
		g := &store.RecordingChapters{}
		row.RecordingChapters = g
		return []any{&g.ChaptersOwned, &g.ChapterSpans}
	}},
	{store.RecordingGroupSeries, 0, func(row *store.RecordingQueryRow) []any {
		g := &store.RecordingSeries{}
		row.RecordingSeries = g
		return []any{&g.Series}
	}},
	{store.RecordingGroupViewing, JoinPlaybackPosition, func(row *store.RecordingQueryRow) []any {
		g := &store.RecordingViewing{}
		row.RecordingViewing = g
		return []any{&g.ResumePositionMs, &g.ResumePositionUpdatedAt, &g.WatchedAt}
	}},
}

// Projection は選んだグループの Scan を持つ。
type Projection struct {
	dialect Dialect
	groups  []groupDef
}

// writeProjection は選んだグループ（依存先を含む）の SELECT リストと FROM/JOIN 節を書く。
// extraJoins はフィルタ・並びが読む JOIN（続きから見るの pp）で、グループを選ばなくても足す。
func writeProjection(sql *strings.Builder, d Dialect, groups store.RecordingGroups, extraJoins Join) Projection {
	groups = groups.WithDependencies()
	p := Projection{dialect: d}
	joins := extraJoins
	sql.WriteString(baseColumns)
	for _, g := range groupDefs {
		if groups&g.group == 0 {
			continue
		}
		p.groups = append(p.groups, g)
		joins |= g.joins
		sql.WriteString(d.GroupColumns(g.group))
	}
	sql.WriteString("\nFROM recordings r")
	for _, j := range joinClauses {
		if joins&j.join != 0 {
			sql.WriteString(j.sql(d))
		}
	}
	return p
}

// Scan は 1 行を読み、選んだグループだけを行に割り当てる。
func (p Projection) Scan(row Scanner) (store.RecordingQueryRow, error) {
	var fields store.RecordingQueryRow
	dest := scanBase(&fields)
	for _, g := range p.groups {
		dest = append(dest, g.scan(&fields)...)
	}
	for i, d := range dest {
		dest[i] = p.dialect.ScanDest(d)
	}
	if err := row.Scan(dest...); err != nil {
		return store.RecordingQueryRow{}, err
	}
	if err := p.dialect.Finish(&fields); err != nil {
		return store.RecordingQueryRow{}, err
	}
	return fields, nil
}

// Get は録画 1 件の文を組む。ごみ箱行も含み、purged の tombstone は返さない。
func Get(d Dialect, recordingID int64, groups store.RecordingGroups) (string, Projection) {
	var sql strings.Builder
	sql.WriteString("\nSELECT")
	p := writeProjection(&sql, d, groups, 0)
	sql.WriteString("\nWHERE r.id = " + d.Arg(recordingID) + " AND r.purged_at IS NULL")
	return sql.String(), p
}

// List は録画一覧の絞り込み + キーセットページングの文を組む。WHERE は条件があるときだけ節を足す。
// `($n IS NULL OR ...)` の形で全軸を並べると、選択条件でも汎用の述語が残り、索引が使われないことがある。
//
// available_encoded_assets は trash かどうかによらず射影する。「ごみ箱では出さない」という規則は
// API の recordingFromListFields（Go 側 1 か所）が DeletedAt で判定する。
//
// **既定は全サイト**（api は不変条件 1 により site に束縛されない）。`?site=` はその上の絞り込みで、
// 「束縛」ではない --- 束縛はプロセスがどの mirakc に触れるかの話で、絞り込みは読み出しの述語にすぎない。
// site 軸を service の識別子に混ぜないのは、混ぜると「あるサイトの録画を全部」がチャンネルの列挙でしか
// 表せず、service だけが他の軸と違う意味論（組の選言）になるため。
func List(d Dialect, f store.RecordingFilter, groups store.RecordingGroups) (string, Projection, error) {
	if (f.Before == nil) != (f.BeforeID == nil) {
		return "", Projection{}, fmt.Errorf("before and beforeId must be given together")
	}
	var sql strings.Builder
	sql.WriteString("\nSELECT")
	// 続きから見るは、グループの選択によらず再生位置で絞って並べる。
	var filterJoins Join
	if f.ContinueWatching {
		filterJoins |= JoinPlaybackPosition
	}
	p := writeProjection(&sql, d, groups, filterJoins)

	var clauses []string
	// trash の有無で基底述語を切り替える。通常一覧では deleted_at だけを絞り、
	// superseded_at は履歴を保つため絞らない。
	if f.Trash {
		clauses = append(clauses, "r.deleted_at IS NOT NULL", "r.purged_at IS NULL")
	} else {
		clauses = append(clauses, "r.deleted_at IS NULL")
	}
	clauses = append(clauses, FilterClauses(d, f)...)
	if f.EncodeRecordingIDs != nil {
		clauses = append(clauses, d.InIDs("r.id", *f.EncodeRecordingIDs))
	}
	// 番組ハブ（`?seriesOf=`）。述語は 1 文で
	// `E(r) = (SELECT E(o) FROM recordings o WHERE o.id = $n)`。起点の E を先に
	// 読んでからその値で絞る 2 文にしない --- 間に分類ルールの commit が挟まると、
	// 起点が自分のハブから消える（docs/data/series.md §8「資源同定: 起点は録画 id」）。
	//
	// **`IS NOT DISTINCT FROM`（MySQL の `<=>`）にしない。** 起点の実効シリーズが NULL
	// （自動キーを導出できず、どのルールも当たらない録画）のとき、NULL 同士を等しいと
	// 見なすと「棚の無い録画を全部集めたハブ」が返る。openapi.yaml が約束しているのは
	// 0 件である。
	//
	// 射影は recording_series ビューを唯一の定義として読む（書き下すと棚・一覧・
	// ハブで実効シリーズの規則が 3 箇所に分かれる）。
	if f.SeriesOf != nil {
		clauses = append(clauses,
			"(SELECT s.value FROM recording_series s WHERE s.recording_id = r.id) = "+
				"(SELECT s.value FROM recording_series s WHERE s.recording_id = "+d.Arg(*f.SeriesOf)+")",
			"r.superseded_at IS NULL")
	}
	if f.ContinueWatching {
		clauses = append(clauses,
			"pp.recording_id IS NOT NULL",
			"r.deleted_at IS NULL",
			"r.purged_at IS NULL",
			"r.superseded_at IS NULL",
			"r.status IN ('recording', 'finished')",
			`NOT EXISTS (
            SELECT 1
            FROM recordings event_recording
            JOIN recording_watched w ON w.recording_id = event_recording.id
            WHERE event_recording.network_id = r.network_id
              AND event_recording.service_id = r.service_id
              AND event_recording.program_start_at = r.program_start_at
        )`)
	}
	// キーセットは (program_start_at, id) の複合で割る（同一 program_start_at
	// の録画は同時刻開始の別チャンネルで普通に発生するため、単独では
	// ページ跨ぎで重複・欠落が出る）。order=asc では不等号を反転する。
	if f.Before != nil {
		op := ">"
		if f.SortDesc {
			op = "<"
		}
		clauses = append(clauses, "(r.program_start_at, r.id) "+op+" ("+d.Arg(*f.Before)+", "+d.Arg(*f.BeforeID)+")")
	}

	orderDir := "ASC"
	if f.SortDesc {
		orderDir = "DESC"
	}
	orderBy := "r.program_start_at " + orderDir + ", r.id " + orderDir
	if f.ContinueWatching {
		orderBy = "pp.updated_at DESC, r.id DESC"
	}
	sql.WriteString("\nWHERE " + strings.Join(clauses, " AND ") +
		"\nORDER BY " + orderBy +
		"\nLIMIT " + d.Arg(f.Limit))
	return sql.String(), p, nil
}

// FilterClauses は録画一覧と棚が共有する絞り込みを、録画 1 件（別名 r）の述語にする。
// 片方だけ直る形にしないため、条件から述語と引数への変換はここ 1 か所に置く。
// ページング・並び順・番組ハブ・エンコード状況・続きから見るは録画一覧だけの軸なので含めない。
func FilterClauses(d Dialect, f store.RecordingFilter) []string {
	var clauses []string
	if f.Q != "" {
		switch f.QTarget {
		case "title":
			clauses = append(clauses, d.Keyword("r.title", f.Q))
		default: // "" または "titleDescription"
			clauses = append(clauses, "("+d.Keyword("r.title", f.Q)+" OR "+d.Keyword("r.description", f.Q)+")")
		}
	}
	if len(f.Genres) > 0 {
		clauses = append(clauses, d.GenresOverlap(f.Genres))
	}
	if len(f.ChannelTypes) > 0 {
		clauses = append(clauses, d.InStrings("r.channel_type", f.ChannelTypes))
	}
	if len(f.Sites) > 0 {
		clauses = append(clauses, d.InStrings("r.site", f.Sites))
	}
	if len(f.Services) > 0 {
		// 行値の IN。(network_id, service_id) の組で OR する形なので、
		// network_id と service_id を別々に絞る（＝直積になる）形とは違う。
		pairs := make([]string, len(f.Services))
		for i, service := range f.Services {
			pairs[i] = "(" + d.Arg(service.NetworkID) + ", " + d.Arg(service.ServiceID) + ")"
		}
		clauses = append(clauses, "(r.network_id, r.service_id) IN ("+strings.Join(pairs, ", ")+")")
	}
	if f.Status != "" {
		clauses = append(clauses, "r.status = "+d.Arg(f.Status))
		// 通常一覧の status=failed だけは、本物の record に置き換わった擬似
		// failed 行によるホーム警告の偽陽性を防ぐ。無条件一覧・trash 一覧は
		// 履歴を維持するため絞らない（docs/frontend/home.md）。
		if !f.Trash && f.Status == "failed" {
			clauses = append(clauses, "r.superseded_at IS NULL")
		}
	}
	if f.Source != "" {
		clauses = append(clauses, "r.source = "+d.Arg(f.Source))
	}
	if f.RuleID != nil {
		clauses = append(clauses, "r.rule_id = "+d.Arg(*f.RuleID))
	}
	if f.From != nil {
		clauses = append(clauses, "r.program_start_at >= "+d.Arg(*f.From))
	}
	if f.To != nil {
		clauses = append(clauses, "r.program_start_at < "+d.Arg(*f.To))
	}
	return clauses
}
