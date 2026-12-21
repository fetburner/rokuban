package store

import (
	"context"
	"encoding/json"
	"strings"
	"time"
)

// RecordingServiceRef は録画検索の service 軸で使う network ID と service ID。
type RecordingServiceRef struct {
	NetworkID int32
	ServiceID int32
}

// RecordingFilter は録画一覧と棚の読み取り条件を表す。
// ゼロ値のフィールドは「絞り込みなし」を表す。軸どうしは AND で結ぶ。
type RecordingFilter struct {
	// Trash は true のときごみ箱（削除済みで purged でない録画）を返す。
	// false のときは削除されていない録画を返す（置き換わった superseded の行も
	// 履歴として含む）。
	Trash bool

	// Q はキーワードの部分一致。全角半角と大小を正規化して比べ、
	// LIKE の特殊文字は文字どおりに扱う。空なら絞らない。
	Q string
	// QTarget は Q を当てる範囲。"title" はタイトルだけ、"titleDescription" は
	// タイトルと説明。空は "titleDescription" と同じ。
	QTarget string

	// Genres は大分類のいずれかに当たる録画に絞る（軸内 OR）。
	Genres []int16
	// ChannelTypes は放送種別（GR / BS / CS / SKY）のいずれかに絞る（軸内 OR）。
	ChannelTypes []string
	// Sites はサイトのいずれかに絞る（軸内 OR）。空なら全サイト。
	Sites []string
	// Services は (NetworkID, ServiceID) の組のいずれかに絞る（軸内 OR）。
	// site は含まない。site は Sites の別軸で、軸どうしは AND。
	Services []RecordingServiceRef

	// Status は録画の状態に一致する録画に絞る。Trash が false で "failed" のときは、
	// 置き換わった（superseded）行を除く。
	Status string
	// EncodeRecordingIDs はエンコード状態で絞った結果の録画 id 集合。
	// nil は絞らない。空スライスは該当なしを表し 0 件を返す。
	EncodeRecordingIDs *[]int64
	// Source は録画の出どころ（ルール・手動など）に一致する録画に絞る。
	Source string
	// RuleID はそのルールから作られた録画に絞る。
	RuleID *int64
	// SeriesOf は番組ハブの起点になった録画の id。起点と同じ実効シリーズで、
	// superseded でない録画に絞る。起点の実効シリーズが無い（NULL）か、
	// 起点の録画が無ければ 0 件を返す。
	SeriesOf *int64

	// From は番組開始時刻の下限（以上）。
	From *time.Time
	// To は番組開始時刻の上限（未満）。
	To *time.Time

	// SortDesc は番組開始時刻と id の並び順。true は降順（既定の用途）、
	// false は昇順。
	SortDesc bool
	// ContinueWatching は「続きから見る」用の集合を、再生位置の更新が新しい順に返す。
	// 再生位置があり、生きていて、recording または finished で、同じ放送イベントが
	// どの録画でも視聴済みでない録画が対象。
	ContinueWatching bool

	// Before と BeforeID は両方指定するキーセットカーソル。並び順でこの位置より後の
	// 録画を返す。
	Before   *time.Time
	BeforeID *int64

	// Limit は返す最大件数。
	Limit int
}

// RecordingGroups は録画の読み取りで取得する項目グループの集合である。
// 基本情報（RecordingBase）は常に取得するので、集合には含めない。
//
// グループは「その値を求めるのに JOIN や相関副問い合わせが要るか」と「API がどの
// 項目を一緒に導出するか」で分ける。素の列だけを絞っても効果は小さい
// （200 件で約 0.1 ms）ので、recordings の列は基本情報にまとめて常に読む。
// 依存関係（WithDependencies）は API の導出が他のグループの値を読むことから来る。
type RecordingGroups uint16

const (
	// RecordingGroupDrop はドロップの集計（drop_stats）と計測済みかの事実。
	RecordingGroupDrop RecordingGroups = 1 << iota
	// RecordingGroupMedia は再生・配信の入力（原本の大きさ、再生の世代と置き場、
	// 原本の置き場、再生できる encoded 版）。
	RecordingGroupMedia
	// RecordingGroupIngest は原本の取り込み状態を導出する事実。
	RecordingGroupIngest
	// RecordingGroupEncode は処理方針（原本の保持、エンコードプロファイル）と、
	// 完了していないプロファイルの試行。
	RecordingGroupEncode
	// RecordingGroupCM は CM 検出の方針・結果・現在の試行。
	RecordingGroupCM
	// RecordingGroupChapters はチャプターの所有とユーザー層の区間。
	RecordingGroupChapters
	// RecordingGroupSeries は実効シリーズ（recording_series ビュー）。
	RecordingGroupSeries
	// RecordingGroupViewing は再生位置と、同じ放送イベントの視聴済み印。
	RecordingGroupViewing

	// AllRecordingGroups は全グループ。現行の REST の一覧・単体取得と再生状態はこれを取得する（ホームの時間軸はドロップだけ）。
	AllRecordingGroups = RecordingGroupDrop | RecordingGroupMedia | RecordingGroupIngest |
		RecordingGroupEncode | RecordingGroupCM | RecordingGroupChapters |
		RecordingGroupSeries | RecordingGroupViewing
)

// recordingGroupDependencies は、グループの値を API の形へ導出するときに読む別のグループ。
//
//   - Media: encodedAssets[].cutStale は、凍結した区間を現在のチャプターの keep 区間と比べる。
//     media.playbackUrl は、取り消し・失敗で終わった録画の入力を指さないよう、Ingest の
//     HasAbnormallyEndedRecord を読む。
//   - Encode: encodeStatus は、完了したプロファイル（Media の再生できる版）を除き、
//     チャプター未所有の cut プロファイルを awaiting_review にする。
//
// 依存先を取得しないと、導出が未取得のグループの項目を読んで、その場で panic する。
var recordingGroupDependencies = map[RecordingGroups]RecordingGroups{
	RecordingGroupMedia:  RecordingGroupChapters | RecordingGroupIngest,
	RecordingGroupEncode: RecordingGroupMedia | RecordingGroupChapters,
}

// WithDependencies は g に、導出が読む依存先のグループを推移的に足した集合を返す。
// 読み取りの実装は、要求された集合ではなくこの集合を取得する。
func (g RecordingGroups) WithDependencies() RecordingGroups {
	for {
		next := g
		for group, deps := range recordingGroupDependencies {
			if g&group != 0 {
				next |= deps
			}
		}
		if next == g {
			return g
		}
		g = next
	}
}

var recordingGroupNames = []struct {
	group RecordingGroups
	name  string
}{
	{RecordingGroupDrop, "drop"},
	{RecordingGroupMedia, "media"},
	{RecordingGroupIngest, "ingest"},
	{RecordingGroupEncode, "encode"},
	{RecordingGroupCM, "cm"},
	{RecordingGroupChapters, "chapters"},
	{RecordingGroupSeries, "series"},
	{RecordingGroupViewing, "viewing"},
}

// String はグループの名前を | で並べる。空なら "base"（基本情報だけ）。
func (g RecordingGroups) String() string {
	var names []string
	for _, n := range recordingGroupNames {
		if g&n.group != 0 {
			names = append(names, n.name)
		}
	}
	if len(names) == 0 {
		return "base"
	}
	return strings.Join(names, "|")
}

// RecordingQueryRow は録画読み取りが返す素の DB 事実と射影値を持つ。
// API 固有の状態導出は、呼び出し側がこの行から行う。
//
// 選択グループは埋め込みのポインタで持つ。nil は「取得していない」で、取得した値の
// NULL・空・0 とは別の状態である（取得したグループの中の NULL は *T の nil、
// 空や 0 はその値で表す）。取得していないグループの項目を読むと、昇格したフィールドの
// 参照が nil ポインタを辿って panic する。ゼロ値を「未計測」「未視聴」「0 件」と
// 誤って読む代わりに、その場で失敗する。グループを取得したかは、埋め込みの
// フィールド（例: row.RecordingDrop != nil）で確かめる。
//
// 型で組合せを区別する形（グループの組ごとに行の型を作る、型パラメータで持つ）にしないのは、
// 今使う組が全グループとドロップだけの 2 通りで、行を型で分ける費用に見合わないからである。
// 明示的な presence 型（Fetched[T] の Value() で取り出す形）も、誤用を検出するのは同じく
// 実行時で、全項目の読み手を書き換える費用だけが増える。
type RecordingQueryRow struct {
	RecordingBase
	*RecordingDrop
	*RecordingMedia
	*RecordingIngest
	*RecordingEncode
	*RecordingCM
	*RecordingChapters
	*RecordingSeries
	*RecordingViewing
}

// Groups は行が取得したグループの集合を返す。
func (r RecordingQueryRow) Groups() RecordingGroups {
	var g RecordingGroups
	for _, present := range []struct {
		ok    bool
		group RecordingGroups
	}{
		{r.RecordingDrop != nil, RecordingGroupDrop},
		{r.RecordingMedia != nil, RecordingGroupMedia},
		{r.RecordingIngest != nil, RecordingGroupIngest},
		{r.RecordingEncode != nil, RecordingGroupEncode},
		{r.RecordingCM != nil, RecordingGroupCM},
		{r.RecordingChapters != nil, RecordingGroupChapters},
		{r.RecordingSeries != nil, RecordingGroupSeries},
		{r.RecordingViewing != nil, RecordingGroupViewing},
	} {
		if present.ok {
			g |= present.group
		}
	}
	return g
}

// RecordingBase は録画の基本情報。recordings の列だけで、常に取得する。
type RecordingBase struct {
	ID                int64
	Site              string
	RuleID            *int64
	Source            string
	ServiceName       string
	ChannelType       string
	Channel           string
	NetworkID         int32
	ServiceID         int32
	EventID           int32
	Title             string
	Description       *string
	ProgramStartAt    time.Time
	ProgramDurationMs int64
	Status            string
	StartedAt         *time.Time
	EndedAt           *time.Time
	QualityEvents     json.RawMessage
	DeletedAt         *time.Time
	CreatedAt         time.Time
	SeriesKey         *string
}

// RecordingDrop は RecordingGroupDrop の値。
type RecordingDrop struct {
	// 計測記録が無いときも 0 になる。未計測を 0 と混同しない判定は HasMeasuredDropSummary で行う。
	DropPackets            int64
	DropDrops              int64
	DropErrors             int64
	DropScrambled          int64
	HasMeasuredDropSummary bool
}

// RecordingMedia は RecordingGroupMedia の値。
type RecordingMedia struct {
	OriginalSizeBytes  *int64
	PlaybackGeneration *int64
	// PlaybackStore は録画の再生が読む入力（active な原本のコピー、無ければ ingest temp）がある置き場。
	PlaybackStore *string
	// OriginalStore は active な原本のコピーがある置き場（複数あれば置き場名順で先頭）。無ければ nil。
	OriginalStore          *string
	AvailableEncodedAssets json.RawMessage
}

// RecordingIngest は RecordingGroupIngest の値。
type RecordingIngest struct {
	// CommittedOriginalSizeBytes は原本の論理資産の行の大きさ（media_assets.size_bytes）。行が無ければ nil。
	// 行はコピーを全部消した後も残るので、「まだ取り込めていない」（nil）と「取り込んだ後に削除した」
	// （非 nil で RecordingMedia.OriginalSizeBytes が nil）を分ける唯一の材料である（issue #211）。
	// 大きさは、消えた原本を満杯見込みの標本にするのに使う。
	CommittedOriginalSizeBytes *int64
	HasIngestableRecord        bool
	HasAbnormallyEndedRecord   bool
	IngestWrittenBytes         *int64
	IngestExpectedBytes        *int64
	IngestObservedAt           *time.Time
}

// RecordingEncode は RecordingGroupEncode の値。
type RecordingEncode struct {
	KeepOriginal   string
	EncodeProfiles []string
	EncodeAttempts json.RawMessage
}

// RecordingCM は RecordingGroupCM の値。
type RecordingCM struct {
	CMDetect       bool
	CMDetected     bool
	CMRanges       json.RawMessage
	CMAttemptState *string
	CMAttemptStage *string
	CMAttemptError *string
}

// RecordingChapters は RecordingGroupChapters の値。
type RecordingChapters struct {
	ChaptersOwned bool
	ChapterSpans  json.RawMessage
}

// RecordingSeries は RecordingGroupSeries の値。
type RecordingSeries struct {
	Series *string
}

// RecordingViewing は RecordingGroupViewing の値。
type RecordingViewing struct {
	ResumePositionMs        *int64
	ResumePositionUpdatedAt *time.Time
	WatchedAt               *time.Time
}

// RecordingShelf は棚クエリが返す 1 つの実効シリーズの集計結果。
type RecordingShelf struct {
	Value            *string
	Title            string
	Count            int64
	PlayableCount    int64
	UnwatchedCount   int64
	LatestStartAt    time.Time
	RepresentativeID int64
}

// RecordingShelfSnapshots は、絞り込みの無い棚の集計を作り直せる写しとして持つ契約。
// 写しは RecordingQuery.Shelves の無条件の結果そのもので、実効シリーズや未視聴の
// 数え方を別に持たない。写しは変更から少し遅れて追いつく（docs/data/series.md「棚の写し」）。
// 写しを持たない store はこの契約を実装せず、呼び出し元は毎回集計する。
type RecordingShelfSnapshots interface {
	// SnapshotShelves は、filter が絞り込みを持たず、写しが作ってあるとき、公開中の版の棚を返す（served は true）。
	// 絞り込みがあるか、写しがまだ一度も作られていなければ、何も返さずに served を false で返す。呼び出し元は
	// RecordingQuery.Shelves で集計する。読む版は 1 つで、2 つの版が混ざらない。
	SnapshotShelves(ctx context.Context, filter RecordingFilter) (shelves []RecordingShelf, served bool, err error)
}

// RecordingShelfSnapshotBuilder は棚の写しを作り直す側の契約。
type RecordingShelfSnapshotBuilder interface {
	// RebuildShelves は無条件の棚を集計し直し、新しい版として公開する。古い版は消す。
	// 同時に動く作り直しは 1 本だけで、後から来た作り直しは先の作り直しの commit を待つ。
	// 公開したら、棚が変わったことを SSE のトピック shelves で知らせる。
	RebuildShelves(ctx context.Context) error
	// ListenShelvesDirty は、棚の値を変えうる書き込みの commit を購読する。購読が確立したら
	// ready を呼び、合図のたびに out へ送る。合図はヒントで、配送は保証しない。
	// 接続が切れたら error を返し、ctx が終わったら ctx.Err() を返す。
	ListenShelvesDirty(ctx context.Context, ready func(), out chan<- struct{}) error
}

// RecordingQuery は録画一覧・単体取得・シリーズ棚の読み取り契約。
// 各メソッドは一つの読み取りクエリから結果を返す。グループを選んでも SQL は 1 本のままで、
// 選んだグループの列と JOIN だけを持つ（グループごとに SQL を足す形は往復が増えて遅い）。
type RecordingQuery interface {
	// List はフィルタとキーセットページングを適用した録画行を返す。
	// 行は groups.WithDependencies() のグループを持ち、それ以外のグループは nil である。
	// グループの選択はフィルタ・並び・カーソルの意味を変えない。
	List(ctx context.Context, filter RecordingFilter, groups RecordingGroups) ([]RecordingQueryRow, error)
	// Get は purged されていない録画行を返し、対象が無ければ ErrNotFound を返す。
	// 行が持つグループは List と同じ規則で決まる。
	Get(ctx context.Context, recordingID int64, groups RecordingGroups) (RecordingQueryRow, error)
	// Shelves は生きている録画を実効シリーズごとに集計する。
	// フィルタは一覧と共有する検索軸（status を含む）に適用する。
	// trash・seriesOf・EncodeRecordingIDs・ページング・続きから見る条件は使わない。
	// 検査: contracttest.RunRecordingQuery の「shelves share filtered population with list」。
	Shelves(ctx context.Context, filter RecordingFilter) ([]RecordingShelf, error)
}
