package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/fetburner/rokuban/internal/chapters"
)

// ErrStalePublishPlan は公開中に encoded または派生物の計画が古くなったことを表す。
var ErrStalePublishPlan = errors.New("encoded publish plan is stale")

// ErrPendingMediaAssetCopyMissing は公開前に pending copy の live 行が無くなったことを表す。
var ErrPendingMediaAssetCopyMissing = errors.New("pending media asset copy is no longer live")

// ErrInvalidPublishedObject は、公開の入力の [PublishedObject] が予約と成果物から作られていないことを表す。
var ErrInvalidPublishedObject = errors.New("published object was not built from a reservation and an uploaded object")

// ErrInPlacePathTombstoned は過去に削除された置き場と相対パスの組を再利用しようとしたことを表す。
var ErrInPlacePathTombstoned = errors.New("in-place path is tombstoned")

// ErrGenerationAdvanced は別の pending または公開済みコピーが観測した世代を使用済みにしたことを表す。
var ErrGenerationAdvanced = errors.New("derived media generation advanced")

// ErrIngestCheckpointLeaseHeld は別の ingest worker が同じ録画の writer lease を持つことを表す。
var ErrIngestCheckpointLeaseHeld = errors.New("ingest checkpoint lease is held")

// ErrIngestCheckpointLeaseLost は writer lease の期限切れまたは所有者・世代の変更を表す。
var ErrIngestCheckpointLeaseLost = errors.New("ingest checkpoint lease lost")

// IngestProgress は原本の転送中に観測した進捗を表す。
type IngestProgress struct {
	RecordingID    int64
	WrittenBytes   int64
	ExpectedBytes  *int64
	TempRelPath    string
	TempGeneration int64
}

// IngestTempState は進捗行が指す temp ファイルと世代を表す。
type IngestTempState struct {
	TempRelPath    string
	TempGeneration int64
}

// IngestCheckpoint は DB に保存した ingest writer の handoff 状態を表す。
type IngestCheckpoint struct {
	WriterGeneration int64
	CanonicalRelPath string
	Resumed          bool
	Offset           int64
	HashState        []byte
}

// IngestWriterState は mirakc record に対応する writer 世代と現在の HLS 表示先を表す。
type IngestWriterState struct {
	RecordingID      int64
	WriterGeneration int64
	TempRelPath      string
	HasProgress      bool
}

// IngestWriterStateReader は ingest orphan 回収が writer 世代を調べる契約である。
type IngestWriterStateReader interface {
	GetIngestWriterState(ctx context.Context, site, recordID string) (IngestWriterState, bool, error)
}

// EncodeProgress は通知するエンコード進捗を表す。
type EncodeProgress struct {
	RecordingID int64
	Profile     string
	Progress    float64
}

// EncodeProgressReporter はエンコード進捗を通知する。
type EncodeProgressReporter interface {
	// ReportEncodeProgress は encode-progress 通知を送る。
	ReportEncodeProgress(ctx context.Context, progress EncodeProgress) error
}

// CommitOriginalInput は原本アセットの公開に必要な値を表す。
type CommitOriginalInput struct {
	RecordingID int64
	RelPath     string
	SizeBytes   int64
	SHA256      []byte
	// WriterOwner と WriterGeneration は、0 世代なら従来の登録経路として省略できる。
	// ingest worker は両方を指定し、link と DB commit を同じ live lease に fenced する。
	WriterOwner      uuid.UUID
	WriterGeneration int64
}

// ReservationPolicyInputs は予約・意図・上書きから方針を解決する入力を表す。
type ReservationPolicyInputs struct {
	ProgramID    int64
	Base         []byte
	Overrides    []byte
	IntentAction *string
}

// EncodePolicyInputs は保持方針を解決するために必要な DB 状態を表す。
type EncodePolicyInputs struct {
	RecordingID int64
	Source      string
	Site        string
	NetworkID   int32
	ServiceID   int32
	EventID     int32
	Reservation *ReservationPolicyInputs
}

// EncodePolicySnapshot は原本の commit と同時に凍結する方針を表す。
type EncodePolicySnapshot struct {
	KeepOriginal   string
	EncodeProfiles []string
	CMDetect       bool
}

// ResolveEncodePolicy は DB 状態から凍結方針を計算する純粋関数である。
type ResolveEncodePolicy func(EncodePolicyInputs) (EncodePolicySnapshot, error)

// PublishedObject は、派生物の公開で段階の間を渡る 4 つの値を 1 つにまとめた値である。
// 予約（pending のコピー行）のキーと世代、Put した成果物のサイズと SHA-256 を持つ。
// 公開の入力（EncodedPublishInput・ThumbnailPublishInput・SeekTilesPublishInput・
// SmallThumbnailPublishInput）はこの値をそのまま持ち、4 つを別々に詰めない。
//
// 置き場は internal/store にする。公開の入力がこの値を持ち、store は値を作る側の
// internal/mediapublish を import できないからである。フィールドは非公開で、値を作れるのは
// [NewPublishedObject] だけである。本番でそれを呼ぶのは、Put した内容から値を作る
// mediapublish の公開の手順だけで、ほかの本番コードが呼ばないことは常に走る試験
// TestPublishedObjectIsBuiltOnlyByThePublishStep が固定する。そのため本番のコードは、Put と違う
// SHA-256 や、予約と違うキー・世代を公開の tx に渡せない。ゼロ値は予約にも成果物にも
// 由来しないので、公開の実装は [ErrInvalidPublishedObject] で拒否する。
type PublishedObject struct {
	relPath           string
	derivedGeneration int64
	sizeBytes         int64
	sha256            [sha256.Size]byte
}

// NewPublishedObject は、予約した pending のコピー行 reserved と、Put した成果物のサイズと
// SHA-256 から公開の値を作る。キーと世代は reserved から取る。
func NewPublishedObject(reserved PendingMediaAssetCopy, sizeBytes int64, sum [sha256.Size]byte) PublishedObject {
	return PublishedObject{
		relPath: reserved.RelPath, derivedGeneration: reserved.DerivedGeneration,
		sizeBytes: sizeBytes, sha256: sum,
	}
}

// RelPath は予約したコピーのキー（置き場の中の相対パス）を返す。
func (o PublishedObject) RelPath() string { return o.relPath }

// DerivedGeneration は予約したコピーの世代を返す。
func (o PublishedObject) DerivedGeneration() int64 { return o.derivedGeneration }

// SizeBytes は Put した成果物のバイト数を返す。
func (o PublishedObject) SizeBytes() int64 { return o.sizeBytes }

// SHA256 は Put した成果物全体の SHA-256 を、呼び出しごとに新しいスライスで返す。
func (o PublishedObject) SHA256() []byte { return append([]byte(nil), o.sha256[:]...) }

// Validate は、値が予約と成果物から作られていなければ [ErrInvalidPublishedObject] を返す。
// キーが空か、サイズが正でなければ作られていないとみなす。公開の手順は空のファイルを Put しない。
func (o PublishedObject) Validate() error {
	if o.relPath == "" || o.sizeBytes <= 0 || o.derivedGeneration < 0 {
		return ErrInvalidPublishedObject
	}
	return nil
}

// EncodedPublishInput は encoded アセットを公開する判断材料を表す。
type EncodedPublishInput struct {
	RecordingID int64
	Profile     string
	Attempt     int32
	// Object は予約したコピーと Put した成果物である。公開の tx は予約した pending を active にし、
	// サイズと SHA-256 を論理行へ書く。公開前の計画（PlanEncodedPublish を compareObserved なしで呼ぶ）では
	// ゼロ値のまま使う。
	Object PublishedObject
	// Subtitle は同じ公開で active にする字幕で、nil は字幕が無いことを表す。世代は Object と同じでなければならない。
	// 字幕を持たない公開では、以前の世代の字幕の行は現行でなくなる（obsolete_subtitle_assets）。
	Subtitle *PublishedObject
	// ObservedGeneration は worker が観測した論理行の derived_generation で、nil は観測時に行が無かったことを表す。
	ObservedGeneration *int64
	Cut                bool
	KeepRanges         []chapters.Range
	HasRebuildRequest  bool
	RequestedKeep      []chapters.Range
}

// ValidateSubtitle は Subtitle があるとき、予約と成果物から作られ、世代が Object と同じことを確かめる。
func (in EncodedPublishInput) ValidateSubtitle() error {
	if in.Subtitle == nil {
		return nil
	}
	if err := in.Subtitle.Validate(); err != nil {
		return err
	}
	if in.Subtitle.DerivedGeneration() != in.Object.DerivedGeneration() {
		return fmt.Errorf("subtitle generation %d differs from encoded generation %d: %w",
			in.Subtitle.DerivedGeneration(), in.Object.DerivedGeneration(), ErrInvalidPublishedObject)
	}
	return nil
}

// ThumbnailObservation は再選択前に読んだサムネイルを表す。
type ThumbnailObservation struct {
	Store             string
	ID                int64
	RelPath           string
	SeekMs            *int64
	DerivedGeneration int64
}

// ThumbnailPublishInput はサムネイルを公開する判断材料を表す。
type ThumbnailPublishInput struct {
	RecordingID  int64
	SeekMs       int64
	InputAssetID int64
	InputStore   string
	Expected     *ThumbnailObservation
	// Object は EncodedPublishInput と同じ意味である。
	Object PublishedObject
}

// SeekTilesPublishInput はシークタイルを公開する判断材料を表す。
type SeekTilesPublishInput struct {
	RecordingID int64
	// Object は EncodedPublishInput と同じ意味である。
	Object PublishedObject
}

// SmallThumbnailPublishInput は小さいサムネイルを公開する判断材料を表す。
// SourceGeneration は縮小元にした本体サムネイルの世代（derived_generation）で、公開の tx が
// active な本体の世代と一致するかを確かめる。本体は作り直すと新しい世代を予約する。
type SmallThumbnailPublishInput struct {
	RecordingID int64
	// Kind は公開する小さい版の種別で、thumb_sm か thumb_xs である。
	Kind string
	// Object は小さいサムネイル自身の予約と成果物で、意味は EncodedPublishInput と同じである。
	Object           PublishedObject
	SourceGeneration int64
}

// PendingMediaAssetCopy は、派生物の Store.Put 前に commit する pending のコピー行を表す。
// 公開の tx が同じ行を active にするまで、読み手には現行のコピーとして見えない。
type PendingMediaAssetCopy struct {
	RecordingID       int64
	Kind              string
	Profile           *string
	RelPath           string
	SizeBytes         int64
	DerivedGeneration int64
	// ReserveNewGeneration は既存のどのコピーも使っていない世代の予約を要求する。
	// 出力の内容が毎回変わる encode は、公開前に止まった試行の key を再利用してはならない。
	ReserveNewGeneration bool
}

// Validate は Kind が encoded、subtitle、thumbnail、seek_tiles、thumb_sm、thumb_xs のいずれかであることを検証する。
// RecordingID > 0、SizeBytes >= 0、DerivedGeneration >= 0 であることも検証する。
// encoded と subtitle では空でない Profile を求め、他の kind では Profile が nil または空文字であることを求める。
// 複数が不正な場合は、Kind、RecordingID・SizeBytes・DerivedGeneration、Profile の順で最初の検査エラーを返す。
func (in PendingMediaAssetCopy) Validate() error {
	hasProfile := in.Kind == AssetKindEncoded || in.Kind == AssetKindSubtitle
	if !hasProfile && in.Kind != AssetKindThumbnail && in.Kind != AssetKindSeekTiles && !IsSmallThumbnailKind(in.Kind) {
		return fmt.Errorf("pending copy kind %q is not a derived media asset", in.Kind)
	}
	if in.RecordingID <= 0 || in.SizeBytes < 0 || in.DerivedGeneration < 0 {
		return errors.New("pending copy requires a positive recording ID and non-negative size and generation")
	}
	if hasProfile != (in.Profile != nil && *in.Profile != "") {
		return errors.New("an encoded or subtitle pending copy requires a profile; other derived kinds must not have one")
	}
	return nil
}

// CheckPendingMediaAssetCopyGeneration は予約する世代が maxGeneration より小さければ ErrGenerationAdvanced を返す。
// reserveNewGeneration が true の場合は maxGeneration と同じ世代も拒否する。
// maxGeneration には既存コピーの世代の最大値を渡す。既存コピーがなければ -1 を渡す。
func CheckPendingMediaAssetCopyGeneration(derivedGeneration, maxGeneration int64, reserveNewGeneration bool) error {
	if derivedGeneration < maxGeneration || (reserveNewGeneration && derivedGeneration == maxGeneration) {
		return fmt.Errorf("generation %d is not newer than used generation %d: %w",
			derivedGeneration, maxGeneration, ErrGenerationAdvanced)
	}
	return nil
}

// DerivedMediaPublisher は encoded・字幕・サムネイル・シークタイルを派生物置き場へ公開する契約である。
type DerivedMediaPublisher interface {
	// PreparePendingMediaAssetCopy は Store.Put の前に pending のコピー行を commit する。
	// 入力検証の詳細は [PendingMediaAssetCopy.Validate]、世代の拒否条件は [CheckPendingMediaAssetCopyGeneration] にある。
	// 複数の入力が不正な場合は、Kind、RecordingID・SizeBytes・DerivedGeneration、Profile、RelPath の順で最初のエラーを返す。
	// この順のうち Profile が RelPath より先であることは、契約テスト preparation rejects invalid input before any row が両方言で固定する。
	PreparePendingMediaAssetCopy(ctx context.Context, input PendingMediaAssetCopy) error
	// HasLiveMediaAssetCopy は置き場に未削除のコピー行があるかを返す。
	HasLiveMediaAssetCopy(ctx context.Context, relPath string) (bool, error)
	// 4 つの公開は、入力の Object が予約した pending のコピー行を active にする。予約を経ずに
	// active の行を書く経路は無い。Object が [PublishedObject.Validate] を通らなければ公開せず、
	// [ErrInvalidPublishedObject] を返す（契約テスト「publish rejects an object not built from a reservation」）。
	//
	// PublishEncoded は encode の計画を再確認し、Put 済みの予約を active にする。
	PublishEncoded(ctx context.Context, input EncodedPublishInput, publish func() error) (published bool, err error)
	// PublishThumbnail はサムネイルの資格を再確認し、Put 済みの予約を active にする。
	PublishThumbnail(ctx context.Context, input ThumbnailPublishInput, publish func() error) (published bool, err error)
	// PublishSeekTiles はシークタイルの資格を再確認し、Put 済みの予約を active にする。
	PublishSeekTiles(ctx context.Context, input SeekTilesPublishInput, publish func() error) (published bool, err error)
	// PublishSmallThumbnail は本体サムネイルの世代を再確認し、Put 済みの予約を active にする。
	PublishSmallThumbnail(ctx context.Context, input SmallThumbnailPublishInput, publish func() error) (published bool, err error)
}

// InPlaceRecording は既存ファイル群を登録する録画メタデータを表す。
// Site と放送 identity（NetworkID・ServiceID・EventID）が冪等性キーである。
type InPlaceRecording struct {
	Source            string
	Site              string
	NetworkID         int32
	ServiceID         int32
	EventID           int32
	ServiceName       string
	ChannelType       string
	Channel           string
	Title             string
	ProgramStartAt    time.Time
	ProgramDurationMs int64
	Status            string
	StartedAt         *time.Time
	EndedAt           *time.Time
}

// InPlaceAsset は登録する既存ファイルを表す。RelPath は media_dir からの相対パスである。
// Profile は Kind が encoded か subtitle のときに限り必須で、original・thumbnail・seek_tiles は持たない。
type InPlaceAsset struct {
	Kind    string
	Profile *string
	RelPath string
	// SizeBytes は inplace.Register がファイルを計測して埋める。呼び出し側が渡した値は使わない。
	SizeBytes int64
}

// InPlaceInput は一つの録画と、その録画に属する既存ファイル群を表す。
// Assets は空にしない。アセットを持たない録画には復旧上の意味がない。
type InPlaceInput struct {
	Recording InPlaceRecording
	Assets    []InPlaceAsset
}

// InPlaceResult は登録した行の識別子を表す。
type InPlaceResult struct {
	RecordingID int64
	AssetIDs    []int64
}

// MediaPublish は原本・派生物の公開と in-place 登録を永続化する。
//
// publish 関数を取るメソッドは、すべて次の規則に従う。各メソッドは自身の tx を開く。
// store は検査と行の書き込みを終えた後、commit の前に publish を 1 回だけ呼ぶ。
// 検査で公開しないと決めたときは呼ばない。
// publish がエラーを返したら、store は rollback してそのエラーを返す。
// publish が成功した後に commit が失敗したら、store はエラーを返し、公開物は行を持たない孤児として残る。
// 呼び出し側は公開物を消さず、孤児の監査に任せる。
// 検査: contracttest.RunMediaPublish の「original callback failure rolls back rows」（rollback）、
// 「commit failure after publish returns an error and leaves no rows」（commit 失敗後の孤児）。
type MediaPublish interface {
	// AcquireIngestCheckpoint は録画の writer lease を取り、前の clean handoff を返す。
	// live lease が別にある場合は acquired=false を返す。unclean handoff では新世代から始める。
	AcquireIngestCheckpoint(ctx context.Context, recordingID int64, owner uuid.UUID, ttl time.Duration) (checkpoint IngestCheckpoint, acquired bool, err error)
	// ReserveIngestRelPath は原本の canonical path を一度だけ保存し、lease が有効な間にその値を返す。
	ReserveIngestRelPath(ctx context.Context, recordingID int64, owner uuid.UUID, relPath string) (string, error)
	// ResetIngestCheckpoint は、handed_off のファイルと hash state が一致しないときに新 writer 世代へ進む。
	ResetIngestCheckpoint(ctx context.Context, recordingID int64, owner uuid.UUID, writerGeneration int64) (int64, error)
	// SaveIngestCheckpoint は同期・close 済み temp の offset と hash state を clean handoff として保存する。
	SaveIngestCheckpoint(ctx context.Context, recordingID int64, owner uuid.UUID, writerGeneration int64, offset int64, hashState []byte) error
	// SaveIngestFinalHandoff は全量の temp を lease を保ったまま保存する。link より前に呼ぶ。
	SaveIngestFinalHandoff(ctx context.Context, recordingID int64, owner uuid.UUID, writerGeneration int64, offset int64, hashState []byte) error
	// ReleaseIngestCheckpoint は失敗で終わる writer の lease を解放する。handed_off には触らない。
	ReleaseIngestCheckpoint(ctx context.Context, recordingID int64, owner uuid.UUID) error
	// DiscardIngestCheckpoint は現在の writer が所有する進捗行を削除し、checkpoint は世代を進めて lease を切る。
	DiscardIngestCheckpoint(ctx context.Context, recordingID int64, owner uuid.UUID, writerGeneration int64) (bool, error)
	// GetIngestTempState は進捗行の temp パスと世代を返す。行が無ければ nil, nil を返す。
	GetIngestTempState(ctx context.Context, recordingID int64) (*IngestTempState, error)
	// NextIngestTempGeneration は新しい temp ファイルに割り当てる世代を採番する。
	NextIngestTempGeneration(ctx context.Context) (int64, error)
	// ClearIngestProgress は録画の ingest 進捗行を削除する。行が無くても成功する。
	// 検査: contracttest.RunMediaPublish の「clearing ingest progress is idempotent」。
	ClearIngestProgress(ctx context.Context, recordingID int64) error
	// CommitOriginal は原本の SHA-256・進捗の削除・凍結方針を一つの tx で確定する。
	// 進捗行が必要である（原本の世代を進捗行から写す）。行が無ければ原本を作らずエラーを返す。
	// 同じ rel_path の原本が既にあれば ErrConflict を返し、publish は呼ばない。
	// resolvePolicy は同じ tx で読んだ予約・上書き・意図に対して 1 回だけ呼ぶ。
	// 検査: contracttest.RunMediaPublish の「original publication freezes policy and clears progress atomically」、
	// 「original publication rejects an occupied rel_path without publishing」。
	CommitOriginal(ctx context.Context, input CommitOriginalInput, resolvePolicy ResolveEncodePolicy, publish func() error) error
	// PublishEncoded は試行・desired・作り直し要求・cut 区間を再確認し、ファイルの SHA-256 と encoded を公開する。
	// 同じ録画の版の削除・事後追加と直列化する。cut の公開はさらに、チャプター編集・作り直し要求の書き込みとも直列化する。
	// 計画が古くなっていたら ErrStalePublishPlan を返す。公開しないと決めたときは published=false を返す。
	// 検査: contracttest.RunMediaPublish の「encoded publication rechecks attempt and desired profiles」、
	// 「encoded pending copy adopts its matching observed generation」、「encoded pending copy with a different generation skips」、
	// 「cut publication serializes with chapter edits」、「cut publication waits for an open chapter edit and rechecks」、
	// 「encoded publication waits for an open removal and rechecks」。
	// ErrStalePublishPlan を返す経路と、作り直し要求の書き込みとの直列化は契約テストでは未検証。
	PublishEncoded(ctx context.Context, input EncodedPublishInput, publish func() error) (published bool, err error)
	// PublishThumbnail は録画とサムネイルの状態を再確認し、ファイルの SHA-256 とともに公開する。
	// 同じ録画のごみ箱移動・完全削除と直列化し、ごみ箱か削除済みの録画は公開しない。
	// 置き換えは、同じ録画への別のサムネイル公開とも直列化する。
	// 初回の公開は、active な行が既にあれば公開しない。置き換えは、観測した行（id・rel_path・seek）が
	// 変わっておらず、入力の原本が active なときだけ行う（契約テストでは未検証）。
	// 検査: contracttest.RunMediaPublish の「thumbnail and seek tiles skip trashed recordings and existing assets」。
	// 直列化は契約テストでは未検証。
	PublishThumbnail(ctx context.Context, input ThumbnailPublishInput, publish func() error) (published bool, err error)
	// PublishSeekTiles は録画とシークタイルの状態を再確認し、ファイルの SHA-256 とともに公開する。
	// 同じ録画のごみ箱移動・完全削除と直列化し、ごみ箱か削除済みの録画は公開しない。
	// 検査: contracttest.RunMediaPublish の「thumbnail and seek tiles skip trashed recordings and existing assets」。
	// 直列化は契約テストでは未検証。
	PublishSeekTiles(ctx context.Context, input SeekTilesPublishInput, publish func() error) (published bool, err error)
	// PublishSmallThumbnail は録画と本体サムネイルの状態を再確認し、小さい版（input.Kind）を公開する。
	// 本体が無い・ごみ箱・削除済み・本体の世代が入力と違うときは公開しない（published=false, err=nil）。
	// 同じ本体から作った同じ kind の小さい版が active なら公開しない。Kind が小さい版でなければエラーを返す。
	PublishSmallThumbnail(ctx context.Context, input SmallThumbnailPublishInput, publish func() error) (published bool, err error)
	// RegisterInPlace は既存ファイルを指す録画とアセットの行を一つの tx で登録する。
	// 同じ rel_path の行が既にあれば、その録画を再利用して冪等に登録し、active な行があればその行の録画とアセットを返す。
	// 既存の行の検査は PlanInPlaceRegistration が行う。拒否するときは ErrConflict を返し、墓石のパスでは ErrInPlacePathTombstoned も併せて返す。
	// 既存の論理資産は、この置き場に生きたコピーが無く、パスの世代が現行と等しいときだけ書き換え、それ以外は ErrConflict で拒否する。論理資産が無ければ条件なしで新しく作る。
	// upsert は、録画がごみ箱か消去済みなら論理資産を作りも書き換えもしない。この条件は並行するごみ箱移動への備えで、契約テストでは未検証。
	// 検査: contracttest.RunMediaPublish の「in-place registration is idempotent and reuses its active path」、
	// 「in-place registration rejects assets of different recordings」、「in-place registration rejects a tombstoned path until it is renamed」、
	// 「in-place registration rejects a path of a trashed or purged recording」、「in-place registration rejects a deleting or pending copy」、
	// 「in-place registration rejects a kind or profile mismatch」、「in-place registration rejects an existing asset unless all conditions hold」。
	RegisterInPlace(ctx context.Context, input InPlaceInput) (InPlaceResult, error)
	// UpsertIngestProgress は転送中の進捗を記録する。tx を持たず、失敗は ingest を止めない。
	UpsertIngestProgress(ctx context.Context, progress IngestProgress) error
	// UpdateIngestProgress は writer lease を検証して進捗を更新する。
	// 新しい writer の offset が見えている古い offset に追いつく前は、temp path と written_bytes の組を維持する。
	UpdateIngestProgress(ctx context.Context, progress IngestProgress, owner uuid.UUID, writerGeneration int64, ttl time.Duration) error
}

// EncodedPublishSkipReason はエンコード公開を飛ばす理由を表す。
type EncodedPublishSkipReason string

const (
	// EncodedPublishSkipDesiredProfileExcluded は profile が現在の desired から外れたことを表す。
	EncodedPublishSkipDesiredProfileExcluded EncodedPublishSkipReason = "desired_profile_excluded"
	// EncodedPublishSkipRebuildRequestMissing は要求に束縛されたジョブの要求行が無いことを表す。
	EncodedPublishSkipRebuildRequestMissing EncodedPublishSkipReason = "rebuild_request_missing"
	// EncodedPublishSkipRebuildRequestOverwritten は要求行の keep がジョブの keep から変わったことを表す。
	EncodedPublishSkipRebuildRequestOverwritten EncodedPublishSkipReason = "rebuild_request_overwritten"
	// EncodedPublishSkipCutOwnershipMissing は通常のカット版ジョブが章の所有を失ったことを表す。
	EncodedPublishSkipCutOwnershipMissing EncodedPublishSkipReason = "cut_ownership_missing"
	// EncodedPublishSkipCutKeepChanged は通常のカット版ジョブと現在の keep が異なることを表す。
	EncodedPublishSkipCutKeepChanged EncodedPublishSkipReason = "cut_keep_changed"
	// EncodedPublishSkipAssetSatisfied は active asset が現在の要求を満たすことを表す。
	EncodedPublishSkipAssetSatisfied EncodedPublishSkipReason = "asset_satisfied"
	// EncodedPublishSkipAssetAdvanced は前回観測後に行が進み、既に active ではないことを表す。
	EncodedPublishSkipAssetAdvanced EncodedPublishSkipReason = "asset_advanced"
	// EncodedPublishSkipActiveCutProtected は要求に由来しないジョブが active なカット版を置き換えないことを表す。
	EncodedPublishSkipActiveCutProtected EncodedPublishSkipReason = "active_cut_protected"
)

// EncodedPublishPlan は encoded 公開前に観測した DB 状態から導いた判断である。
type EncodedPublishPlan struct {
	// ObservedGeneration は行の derived_generation（active かは問わない）。nil は行が無いことを表す。
	ObservedGeneration *int64
	// Replaces は cut の公開が active な旧版を置き換えることを表す。
	// tombstone や deleting の行は自分のものではないので含めない。
	Replaces bool
	// Skip は公開を飛ばして成功扱いにする判定である。
	Skip bool
	// SkipReason は公開を飛ばす理由で、Skip が false なら空である。
	SkipReason EncodedPublishSkipReason
	// Stale は計画が古いことを表す。行が active のまま derived_generation だけが観測時から進み、
	// 区間が自分の keep と違う（cut でだけ起きる）。
	// 成功扱いで飛ばすと新しい keep が黙って消えるので、公開せずに計画をやり直す。
	Stale bool
}

// PlanEncodedPublish はエンコード公開の状態を判定する純粋関数である。
// compareObserved が true のときは、worker の観測時と公開 tx で読み直した時点の世代を比べる。
// worker の観測時に行がなく（in.ObservedGeneration が nil）、in.Object が予約から作った値で、
// 現在の行が active でなく世代が in.Object の世代と等しければ、今回の PreparePendingMediaAssetCopy が
// 作った行として扱う。公開 tx が有効化する前の行なので、行が進んだとは判定しない。
// この判定は方言に依らないので internal/store に 1 つだけ置く。Plan の中にあれば呼び出し側が適用を忘れない。
// 「今回の行」と言えるのは、encode が [PendingMediaAssetCopy.ReserveNewGeneration] で世代を予約するからである。
// 契約により既存のどのコピーも使っていない世代しか予約されないので、同じ世代のコピーを持つ別の試行は無い（契約テスト「preparation commits one live copy per store and generation」）。
// compareObserved が false のときは初回観測として扱い、世代を比較しない。そのため採用の影響を受けない（worker のエンコード前の判定がこれに当たる）。
// 区間の比較は量子化後の値どうしで行う。keep は chapters.Derive を通った時点で量子化済みで、
// 凍結側は書き込み時に量子化して入れてある。worker のエンコード前の判定と公開 tx が同じ判定を使う。
func PlanEncodedPublish(in EncodedPublishInput, state EncodedPublishState, compareObserved bool) EncodedPublishPlan {
	var p EncodedPublishPlan
	active := state.EncodedAsset != nil && state.EncodedAsset.Active
	if state.EncodedAsset != nil {
		generation := state.EncodedAsset.DerivedGeneration
		p.ObservedGeneration = &generation
	}
	p.Replaces = in.Cut && active

	if !state.Desired {
		p.Skip = true
		p.SkipReason = EncodedPublishSkipDesiredProfileExcluded
		return p
	}
	if in.HasRebuildRequest {
		if !state.HasRebuildRequest {
			p.Skip = true
			p.SkipReason = EncodedPublishSkipRebuildRequestMissing
			return p
		}
		if !chapters.SameRanges(state.RebuildRequestKeep, in.RequestedKeep) {
			p.Skip = true
			p.SkipReason = EncodedPublishSkipRebuildRequestOverwritten
			return p
		}
	} else if in.Cut {
		if !state.ChapterOwned {
			p.Skip = true
			p.SkipReason = EncodedPublishSkipCutOwnershipMissing
			return p
		}
		if !chapters.SameRanges(state.CurrentCutKeep, in.KeepRanges) {
			p.Skip = true
			p.SkipReason = EncodedPublishSkipCutKeepChanged
			return p
		}
	}

	committed := active
	if committed && in.Cut {
		committed = chapters.SameRanges(state.EncodedAsset.KeepRanges, in.KeepRanges)
	}
	// 採用は予約した値を持つ公開の入力だけに許す。ゼロ値（公開前の計画）は予約を持たない。
	adopted := in.Object.Validate() == nil && in.ObservedGeneration == nil && state.EncodedAsset != nil &&
		!active && state.EncodedAsset.DerivedGeneration == in.Object.DerivedGeneration()
	moved := compareObserved && !adopted && !sameGeneration(in.ObservedGeneration, p.ObservedGeneration)
	p.Stale = moved && !committed && active
	if p.Stale {
		return p
	}
	if committed {
		p.Skip = true
		p.SkipReason = EncodedPublishSkipAssetSatisfied
		return p
	}
	if moved {
		p.Skip = true
		p.SkipReason = EncodedPublishSkipAssetAdvanced
		return p
	}
	if in.Cut && !in.HasRebuildRequest && active {
		p.Skip = true
		p.SkipReason = EncodedPublishSkipActiveCutProtected
	}
	return p
}

// sameGeneration は 2 つの観測世代を比べる。両方 nil（行が無い）なら等しく、片方だけ nil なら異なる。
func sameGeneration(a, b *int64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
