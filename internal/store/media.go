package store

import (
	"context"
	"time"

	"github.com/fetburner/rokuban/internal/chapters"
)

// MediaAsset は配信または解析に使う確定済みメディアアセットを表す。
type MediaAsset struct {
	ID        int64
	Store     string
	RelPath   string
	SizeBytes int64
}

// RecordingPlaybackInputKind は録画の再生入力の種別を表す。
type RecordingPlaybackInputKind uint8

const (
	// RecordingPlaybackInputOriginal は ingest が commit した原本を表す。
	RecordingPlaybackInputOriginal RecordingPlaybackInputKind = iota
	// RecordingPlaybackInputTemp は ingest が書き込み中の temp を表す。
	RecordingPlaybackInputTemp
)

// RecordingPlaybackInput は録画の再生が読む入力と DB 上の状態を表す。
type RecordingPlaybackInput struct {
	Kind             RecordingPlaybackInputKind
	ID               int64
	RelPath          string
	StoreName        string
	SizeBytes        int64
	IngestGeneration int64
	StartedAt        *time.Time
}

// RecordingRemovalState は継続中の録画の再生セッションが確認する録画状態を表す。
type RecordingRemovalState struct {
	DeletedAt    *time.Time
	PurgedAt     *time.Time
	SupersededAt *time.Time
}

// MediaServing は streamer が使うメディアと録画状態の読み取り契約である。
// 「配信可能」と書いたメソッドは、active なコピーがあり（deleting と deleted のアセットは返さない）、録画がごみ箱に無いものを返す。
// 検査: contracttest.RunMedia の「serving returns only active assets」（original と encoded の deleting・deleted）、「serving covers thumbnails and seek tiles」（thumbnail と seek_tiles の deleting・deleted、ごみ箱の録画）。
// 検査: contracttest.RunMedia の「original serving requires a visible copy in the requested store」（置き場ごとの原本取得で deleting・pending・deleted とごみ箱の録画を除外）。
// 検査: contracttest.RunMedia の「serving excludes trashed originals and encoded」（原本と encoded を、置き場を指定しない読み手と置き場束縛の読み手で引き、ごみ箱の録画を除外）。
type MediaServing interface {
	// GetOriginalMediaAssetForServing は配信可能な原本を返す。無ければ ErrNotFound を返す。
	GetOriginalMediaAssetForServing(ctx context.Context, recordingID int64) (MediaAsset, error)
	// GetOriginalMediaAssetForServingInStore は storeName の置き場にコピーがある配信可能な原本を返す。
	// 置き場ごとの URL（/api/media/stores/{store}/recordings/{id}/file）が使う。無ければ ErrNotFound を返す。
	GetOriginalMediaAssetForServingInStore(ctx context.Context, recordingID int64, storeName string) (MediaAsset, error)
	// GetEncodedMediaAssetForServing は指定プロファイルの配信可能な encoded を返す。対象が無ければ ErrNotFound を返す。
	// 検査: contracttest.RunMedia の「serving returns only active assets」（deleting・deleted）と「serving excludes trashed originals and encoded」（ごみ箱）。
	GetEncodedMediaAssetForServing(ctx context.Context, recordingID int64, profile string) (MediaAsset, error)
	// GetThumbnailMediaAssetForServing は配信可能なサムネイルを返す。対象が無ければ ErrNotFound を返す。
	// 検査: contracttest.RunMedia の「serving covers thumbnails and seek tiles」。
	GetThumbnailMediaAssetForServing(ctx context.Context, recordingID int64) (MediaAsset, error)
	// GetSeekTilesMediaAssetForServing は配信可能なシークタイルを返す。対象が無ければ ErrNotFound を返す。
	// 検査: contracttest.RunMedia の「serving covers thumbnails and seek tiles」。
	GetSeekTilesMediaAssetForServing(ctx context.Context, recordingID int64) (MediaAsset, error)
	// GetSubtitleMediaAssetForServing は profile の encoded と同じ世代の、配信可能な字幕を返す。
	GetSubtitleMediaAssetForServing(ctx context.Context, recordingID int64, profile string) (MediaAsset, error)
	// GetSmallThumbnailMediaAssetForServing は本体と同じコマの配信可能な小さい版（kind は thumb_sm か thumb_xs）を返す。
	// 判定は一つのクエリで、行が無い・古いコマ・読めるコピーが無いときは ErrNotFound を返す。呼び出し側は別の版へ戻す。
	GetSmallThumbnailMediaAssetForServing(ctx context.Context, recordingID int64, kind string) (MediaAsset, error)
	// GetActiveOriginalMediaAsset は録画の再生が使う active な原本を返す。対象が無ければ ErrNotFound を返す。
	// 検査: contracttest.RunMedia の「media jobs read active inputs through their contract」。
	GetActiveOriginalMediaAsset(ctx context.Context, recordingID int64) (MediaAsset, error)
	// GetRecordingPlaybackInput は配信可能な原本か ingest temp と世代を返す。対象が無ければ ErrNotFound を返す。
	// 検査: contracttest.RunMedia の「recording playback input shares the committed-original visibility predicate」。
	GetRecordingPlaybackInput(ctx context.Context, recordingID int64) (RecordingPlaybackInput, error)
	// GetRecordingRemovalState は録画の削除・purge・supersede の状態を返す。対象が無ければ ErrNotFound を返す。
	// 検査: contracttest.RunMedia の「recording removal state reports deleted, purged and superseded times」。
	GetRecordingRemovalState(ctx context.Context, recordingID int64) (RecordingRemovalState, error)
}

// OriginalLocator は録画の active な原本のコピーがある置き場を返す。
// 原本を読むジョブを積む側が、物理キュー `{queue}_{store}` の置き場を選ぶのに使う。
// 実装は自分の束縛を無視して全置き場から選ぶ。
type OriginalLocator interface {
	// OriginalStore は録画の active な原本のコピーがある置き場を返す。
	// 複数あれば置き場名順で先頭を返す。無ければ ErrNotFound を返す。
	OriginalStore(ctx context.Context, recordingID int64) (string, error)
	OriginalStoresReader
}

// OriginalStoresReader は reconcile が読み取りジョブを積む置き場を一括で選ぶ契約である。
// 自身の置き場の束縛を無視して全置き場から選ぶ。バッチ読み取りの規則を変更するときは、これを使う reconcile も同時に変わる。
type OriginalStoresReader interface {
	// OriginalStores は recordingIDs のうち active な原本のコピーがある録画の置き場を、1 回の問い合わせで返す。
	// コピーが無い録画は結果に含めない。reconcile が候補の件数に比例して問い合わせないために使う。
	OriginalStores(ctx context.Context, recordingIDs []int64) (map[int64]string, error)
}

// IngestStoreChooser は ingest が書き込む置き場を、置き場の規則から選ぶ。
type IngestStoreChooser interface {
	// DesiredOriginalStoreAtIngest は構築時の方針の規則を
	// 放送終了を現在とみなして（年齢 0 で）評価した置き場を返す。一致する規則が無ければ空文字列を返す。
	DesiredOriginalStoreAtIngest(ctx context.Context, site string) (string, error)
}

// MissingEncodeProfilesParams は未生成 encoded のページ条件を表す。
type MissingEncodeProfilesParams struct {
	AfterRecordingID int64
	RecordingID      *int64
	KnownProfiles    []string
	CutProfiles      []string
	AttemptLimit     int32
	RowLimit         int32
}

// MissingEncodeProfile は不足または作り直しが必要な録画とプロファイルを表す。
type MissingEncodeProfile struct {
	RecordingID   int64
	Profile       string
	IsRebuild     bool
	RequestedKeep []chapters.Range
	DecodeErr     error
}

// EncodeProfileCount はプロファイルごとの録画数を表す。
type EncodeProfileCount struct {
	Profile    string
	Recordings int64
}

// EncodedMeaningEvidence は過去にプロファイル名が持った成果物の意味を表す。
type EncodedMeaningEvidence struct {
	Profile string
	RelPath string
}

// EncodedAssetObservation はエンコード計画が観測した encoded アセットを表す。
// KeepRanges は cut プロファイルの要求で凍結された区間で、凍結されていなければ空である。
type EncodedAssetObservation struct {
	ID int64
	// Active は現行世代のコピーがどこかの置き場で active であることを表す。
	Active            bool
	DerivedGeneration int64
	KeepRanges        []chapters.Range
}

// EncodedPublishState はエンコード公開の判断に使う、同じ時点の DB 状態を表す。
type EncodedPublishState struct {
	Desired            bool
	HasRebuildRequest  bool
	RebuildRequestKeep []chapters.Range
	ChapterOwned       bool
	CurrentCutKeep     []chapters.Range
	EncodedAsset       *EncodedAssetObservation
	// MaxCopyGeneration は pending / deleted を含む encoded コピーの最大世代。
	// 中断した試行が予約した世代を別の encode で再利用しないために使う。
	MaxCopyGeneration *int64
}

// MediaReconcilePage は録画 ID で巡回するメディア reconcile のページ条件を表す。
type MediaReconcilePage struct {
	AfterRecordingID int64
	RecordingID      *int64
	RowLimit         int32
}

// ThumbnailEncodedAsset はサムネイルを切り出せる encoded 1 件を表す。
// Cut の行は、その encoded を作った時点で凍結した keep 区間を持つ。
type ThumbnailEncodedAsset struct {
	MediaAssetID int64
	Store        string
	Profile      string
	RelPath      string
	Cut          bool
	KeepRanges   []chapters.Range
}

// ThumbnailReselectCandidate はサムネイル位置を再評価する入力を表す。
//
// CMRanges / UserSpans / EncodedAssets は、実装が DB の集約結果を型へ戻した値である。
// 戻せない行があれば、ListThumbnailReselectCandidates がその呼び出し全体を失敗させる。
type ThumbnailReselectCandidate struct {
	RecordingID           int64
	Trashed               bool
	ProgramDurationMs     int64
	Owned                 bool
	CMRanges              []chapters.Range
	UserSpans             []chapters.Span
	OriginalMediaAssetID  int64
	OriginalStore         string
	OriginalRelPath       string
	EncodedAssets         []ThumbnailEncodedAsset
	ThumbnailMediaAssetID *int64
	ThumbnailRelPath      *string
	ThumbnailStore        string
	ThumbnailGeneration   int64
	SeekMs                *int64
}

// MediaAssetRelPathViolation はサイト名空間を満たさない原本または encoded を表す。
type MediaAssetRelPathViolation struct {
	ID      int64
	Kind    string
	RelPath string
}

// RecordingEncodeTimes はエンコード締切の計算に使う録画時刻を表す。
type RecordingEncodeTimes struct {
	StartedAt         *time.Time
	EndedAt           *time.Time
	ProgramDurationMs int64
}

// RecordingNotifySubject はエンコード通知に載せる録画の識別情報を表す。
type RecordingNotifySubject struct {
	Site  string
	Title string
}

// ActiveOriginalMediaAssetReader は encode、thumbnail、seek tiles が共有する原本入力の読み取り契約である。
// active な原本を入力に使う点は同じなので、可視性の条件が変わるときはこれらの利用側も同時に変わる。
type ActiveOriginalMediaAssetReader interface {
	// GetActiveOriginalMediaAsset はメディア処理の入力に使う active な原本を返す。
	GetActiveOriginalMediaAsset(ctx context.Context, recordingID int64) (MediaAsset, error)
}

// RecordingEncodeTimesReader は encode の候補列挙と投入に使う録画時刻の読み取り契約である。
// 両方が同じ締切計算の入力を使うため、この読み取りを共有する。
type RecordingEncodeTimesReader interface {
	// GetRecordingEncodeTimes はエンコード締切の計算に使う録画時刻を返す。
	// 録画が無ければ ErrNotFound を返す。
	GetRecordingEncodeTimes(ctx context.Context, recordingID int64) (RecordingEncodeTimes, error)
}

// ThumbnailReselectCandidateReader は thumbnail worker と reconcile が共有する再選択候補の読み取り契約である。
// 両方が同じ候補行を共通の再選択判定へ渡すため、この列挙を共有する。
type ThumbnailReselectCandidateReader interface {
	// ListThumbnailReselectCandidates は既存サムネイルの再選択候補を返す。
	ListThumbnailReselectCandidates(ctx context.Context, page MediaReconcilePage) ([]ThumbnailReselectCandidate, error)
}

// DerivedMediaAssetGenerationReader は thumbnail と seek tiles が共有する派生アセット世代の読み取り契約である。
// 世代の予約規則は両方に共通し、片方だけが変わることはない。
type DerivedMediaAssetGenerationReader interface {
	// GetDerivedMediaAssetGeneration は派生アセットの最大割当済み世代を返す。
	// 回収済みコピーの世代も含む。kind の行が無ければ found=false を返す。
	GetDerivedMediaAssetGeneration(ctx context.Context, recordingID int64, kind string) (generation int64, found bool, err error)
}

// EncodeWorkerMedia は encode worker が使うメディア読み取り契約である。
type EncodeWorkerMedia interface {
	ActiveOriginalMediaAssetReader
	// GetRecordingNotifySubject はエンコード通知に載せる局と番組名を返す。
	// purged の録画も返し、録画が無ければ ErrNotFound を返す。
	// 検査: contracttest.RunMedia の「encode notify subject includes purged recordings」。
	GetRecordingNotifySubject(ctx context.Context, recordingID int64) (RecordingNotifySubject, error)
	// GetEncodedPublishState は desired、作り直し要求、encoded 行と必要なカット版の状態を、
	// ロックを取らずに同じ時点の値として返す（エンコード前の判定用）。
	// cut=true なら encoded 行の凍結 keep も読む。includeCurrentCut=true かつ profile が
	// desired のときだけ、現在の章所有と keep 区間も読む（要求に由来しないカット版ジョブ用）。
	// 検査: contracttest.RunMedia の「encoded publish state reads every field from one snapshot」（同じ時点であることと、途中で行う書き込みを待たせないこと）。
	GetEncodedPublishState(ctx context.Context, recordingID int64, profile string, cut, includeCurrentCut bool) (EncodedPublishState, error)
}

// EncodeReconcileMedia は encode reconcile が候補、方針、時刻、置き場を読む契約である。
type EncodeReconcileMedia interface {
	OriginalStoresReader
	RecordingEncodeTimesReader
	// GetCurrentCutKeep は確認済みチャプターから現在の keep 区間を導出する。
	// 所有状態と区間は同じ時点の 1 回の読み取りで返す。
	// 確認されていなければ owned=false、purged の録画なら ErrNotFound を返す。
	// 検査: contracttest.RunMedia の「current cut keep is derived from owned chapters」（導出）と「current cut keep reads ownership and spans from one snapshot」（同じ時点）。
	GetCurrentCutKeep(ctx context.Context, recordingID int64) (keep []chapters.Range, owned bool, err error)
	// ListMissingEncodeProfiles は不足と満たされていない作り直しを合わせた候補をページ単位で返す。
	ListMissingEncodeProfiles(ctx context.Context, params MissingEncodeProfilesParams) ([]MissingEncodeProfile, error)
	// ListUnsatisfiableEncodeProfiles は現在の設定に無い desired profile と録画数を返す。
	ListUnsatisfiableEncodeProfiles(ctx context.Context, knownProfiles []string) ([]EncodeProfileCount, error)
	// ListCutAwaitingReview は確認待ちの cut profile と録画数を返す。
	ListCutAwaitingReview(ctx context.Context, profiles []string) ([]EncodeProfileCount, error)
}

// EncodeProfileMeaningReader は起動時に encode profile の意味を検査する証拠の読み取り契約である。
type EncodeProfileMeaningReader interface {
	// ListEncodedMeaningEvidence は過去の encoded と作り直し要求から意味の証拠を返す。
	ListEncodedMeaningEvidence(ctx context.Context) ([]EncodedMeaningEvidence, error)
}

// ThumbnailWorkerMedia は thumbnail worker が入力、既存資産、再選択候補を読む契約である。
type ThumbnailWorkerMedia interface {
	ActiveOriginalMediaAssetReader
	ThumbnailReselectCandidateReader
	DerivedMediaAssetGenerationReader
	// HasActiveThumbnailMediaAsset は active なサムネイルがあれば true を返す。
	HasActiveThumbnailMediaAsset(ctx context.Context, recordingID int64) (bool, error)
}

// ThumbnailReconcileMedia は thumbnail reconcile がサムネイル・seek tiles の候補と置き場を読む契約である。
type ThumbnailReconcileMedia interface {
	OriginalStoresReader
	ThumbnailReselectCandidateReader
	// ListMissingThumbnailRecordings はサムネイルが無い録画をページ単位で返す。
	ListMissingThumbnailRecordings(ctx context.Context, page MediaReconcilePage) ([]int64, error)
	// ListMissingSeekTilesRecordings はシークタイルが無い録画をページ単位で返す。
	ListMissingSeekTilesRecordings(ctx context.Context, page MediaReconcilePage) ([]int64, error)
	// ListMissingSmallThumbnailRecordings は、active な本体サムネイルと同じコマの小さい版（thumb_sm と thumb_xs）の
	// どちらかが無い録画をページ単位で返す。1 つのジョブが両方を作るので、欠けた kind は返さない。
	ListMissingSmallThumbnailRecordings(ctx context.Context, page MediaReconcilePage) ([]SmallThumbnailCandidate, error)
}

// SmallThumbnailCandidate は小さいサムネイルを作る入力を表す。
// InputStore と RelPath は縮小元の本体サムネイルのコピーの場所、SourceGeneration はその本体の現行の世代である。
// Store は小さいサムネイルを作って公開する FS の置き場（ジョブの投入先）で、本体のコピーが FS ならそれ、
// そうでなければ原本のコピーがある FS の置き場である。
type SmallThumbnailCandidate struct {
	RecordingID      int64
	RelPath          string
	SourceGeneration int64
	InputStore       string
	Store            string
}

// SmallThumbnailMedia は small thumbnail worker が本体の世代を読み、同じコマの有無を確かめる契約である。
type SmallThumbnailMedia interface {
	DerivedMediaAssetGenerationReader
	// HasActiveSmallThumbnailForSource は、同じ本体の世代（sourceGeneration）から作った active な小さい版（kind）が
	// 派生の置き場（またはステージング）にあれば true を返す。投入先の置き場では判定しない。
	// 遠隔の派生物は転送の後で FS から消えるため、投入先で判定すると作り直しが止まらなくなる。
	HasActiveSmallThumbnailForSource(ctx context.Context, recordingID, sourceGeneration int64, kind string) (bool, error)
}

// SeekTilesMedia は seek tiles worker が原本と世代を読む契約である。
type SeekTilesMedia interface {
	ActiveOriginalMediaAssetReader
	DerivedMediaAssetGenerationReader
	// HasActiveSeekTilesMediaAsset は active なシークタイルがあれば true を返す。
	HasActiveSeekTilesMediaAsset(ctx context.Context, recordingID int64) (bool, error)
}

// MediaAssetRelPathNamespaceReader は worker 起動時の rel_path 名前空間検査に使う契約である。
type MediaAssetRelPathNamespaceReader interface {
	// FindInvalidMediaAssetRelPath は予約されたサイト名空間の外にある原本または encoded を返す。
	// 違反が無ければ nil, nil を返す。見るのは deleted でない original と encoded のコピーだけで、thumbnails/ の名前空間に置くサムネイルとシークタイルは見ない。sites// のような空の site 成分も違反に数える。
	// 検査: contracttest.RunMedia の「namespace guard accepts site paths and rejects malformed ones」、「namespace guard rejects unprefixed originals and encoded files」、
	// 「namespace guard leaves thumbnails and seek tiles to their own namespace」。
	FindInvalidMediaAssetRelPath(ctx context.Context) (*MediaAssetRelPathViolation, error)
}

// MediaReconcile はメディア処理、reconcile、起動時検査の契約を束ねる fixture と bootstrap 用の合成契約である。
// worker の各処理と検査関数は用途別の interface を受け取る。
type MediaReconcile interface {
	OriginalLocator
	EncodeWorkerMedia
	EncodeReconcileMedia
	EncodeProfileMeaningReader
	ThumbnailWorkerMedia
	ThumbnailReconcileMedia
	SeekTilesMedia
	SmallThumbnailMedia
	MediaAssetRelPathNamespaceReader
}

// IngestPrecheck は転送前の冪等性・衝突確認に使う読み取り契約である。
type IngestPrecheck interface {
	// HasOriginalMediaAsset は kind='original' の media_asset 行があれば true を返す。
	// state は問わない。行の存在が原本のコミットを表す。
	// 検査: contracttest.RunMedia の「ingest precheck recognizes committed originals in every state」。
	HasOriginalMediaAsset(ctx context.Context, recordingID int64) (bool, error)
	// GetIngestOriginalRelPath は置き場にある原本コピーの rel_path を state に関係なく返す。
	GetIngestOriginalRelPath(ctx context.Context, recordingID int64) (string, error)
	// GetLiveMediaAssetRecordingID は削除済みでない行の recording_id を返す。
	// 転送前のヒントであり、一意性の最終判定ではない。対象は削除済みでない行
	// （state <> 'deleted'）で、state='deleting' の行も衝突に数える。墓石はここでは
	// 返さないが、(store, rel_path) の一意索引が墓石のパスへの INSERT を拒む。
	// 検査: contracttest.RunMedia の「live rel_path precheck skips tombstones and counts deleting rows」。
	GetLiveMediaAssetRecordingID(ctx context.Context, relPath string) (int64, error)
}

// EncodeQueueParams は API が encode 待機列を作る条件を表す。
type EncodeQueueParams struct {
	KnownProfiles []string
	CutProfiles   []string
	AttemptLimit  int32
}

// EncodeQueueEntry は待機中または実行中の encoded 1 件を表す。
type EncodeQueueEntry struct {
	RecordingID int64
	Running     bool
}

// RecordingDropStat は原本の PID 別ドロップ統計を表す。
type RecordingDropStat struct {
	Pid       int32
	Packets   int64
	Drops     int64
	Errors    int64
	Scrambled int64
	PidType   *string
}

// RecordingDropPosition は録画内でドロップを観測した位置を表す。
type RecordingDropPosition struct {
	Pid        int32
	ByteOffset int64
	ElapsedMs  *int64
	// BroadcastAt は読むときに導出した放送時刻（BroadcastTime）。原本の放送時刻の
	// アンカーが無いか、ElapsedMs が無ければ nil。
	BroadcastAt *time.Time
}

// BroadcastTime はアンカー（anchorJST の時点の経過が anchorElapsedMs）から、経過
// elapsedMs の位置の放送時刻を返す。どれかが欠けていれば nil。
func BroadcastTime(anchorJST *time.Time, anchorElapsedMs, elapsedMs *int64) *time.Time {
	if anchorJST == nil || anchorElapsedMs == nil || elapsedMs == nil {
		return nil
	}
	at := anchorJST.Add(time.Duration(*elapsedMs-*anchorElapsedMs) * time.Millisecond)
	return &at
}

// MediaReader は API がメディア関連の読み取りに使う契約である。
type MediaReader interface {
	// ListEncodeQueue は現在の設定で未生成の encoded と実行状態を返す。
	ListEncodeQueue(ctx context.Context, params EncodeQueueParams) ([]EncodeQueueEntry, error)
	// ListAwaitingReviewRecordingIDs は確認待ちの録画 ID を重複なしで返す。
	ListAwaitingReviewRecordingIDs(ctx context.Context, cutProfiles []string) ([]int64, error)
	// ListRecordingDropStats は録画の PID 別ドロップ統計を返す。
	ListRecordingDropStats(ctx context.Context, recordingID int64) ([]RecordingDropStat, error)
	// ListRecordingDropPositions は録画のドロップ観測位置を PID 別に返す。
	ListRecordingDropPositions(ctx context.Context, recordingID int64) ([]RecordingDropPosition, error)
}
