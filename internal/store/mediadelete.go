package store

import (
	"context"
	"time"
)

// MediaDeleteAsset は物理削除の対象になった物理コピーを表す。
type MediaDeleteAsset struct {
	// ID は物理コピー行の ID。
	ID           int64
	MediaAssetID int64
	RecordingID  int64
	RelPath      string
	SizeBytes    int64
	Kind         string
	Generation   int64
}

// MediaDeleteRevertCandidate は削除条件から外れた deleting アセットを表す。
type MediaDeleteRevertCandidate struct {
	// ID は物理コピー行の ID。
	ID           int64
	MediaAssetID int64
	RecordingID  int64
	RelPath      string
	Kind         string
}

// MediaDelete は削除 reconcile がメディアアセットの削除状態を読み書きする契約である。
type MediaDelete interface {
	// ListPendingDeleteAssets は、削除条件を満たす deleting アセットを返す。
	// 原本・配置の規則は、この契約を構築した store に束ねる。配置削除を使わない store は空の方針を渡す。
	ListPendingDeleteAssets(ctx context.Context, graceCutoff, overlapCutoff time.Time, limit int32) ([]MediaDeleteAsset, error)
	// ListUnqualifiedDeletingAssets は、現在どの削除条件も満たさない deleting アセットを返す。
	// 配置削除の規則は、この契約を構築した store に束ねる。
	ListUnqualifiedDeletingAssets(ctx context.Context, graceCutoff, overlapCutoff time.Time, limit int32) ([]MediaDeleteRevertCandidate, error)
	// ListOldGenerationMediaAssetCopiesToDelete は overlap を過ぎた旧世代コピーを返す。
	ListOldGenerationMediaAssetCopiesToDelete(ctx context.Context, overlapCutoff time.Time, limit int32) ([]MediaDeleteAsset, error)
	// ListTrashAssetsToDelete は、ごみ箱の猶予を過ぎたか即時削除を要求されたアセットを返す。
	ListTrashAssetsToDelete(ctx context.Context, graceCutoff time.Time, limit int32) ([]MediaDeleteAsset, error)
	// ListUntilEncodedOriginalsToDelete は、派生物が揃った until_encoded 原本を返す。
	ListUntilEncodedOriginalsToDelete(ctx context.Context, limit int32) ([]MediaDeleteAsset, error)
	// ListRemovedEncodedAssetsToDelete は、利用者が外した encoded アセットを返す。
	ListRemovedEncodedAssetsToDelete(ctx context.Context, limit int32) ([]MediaDeleteAsset, error)
	// ListObsoleteSubtitleAssetsToDelete は、元の encoded が無くなった字幕を返す（obsolete_subtitle_assets）。
	ListObsoleteSubtitleAssetsToDelete(ctx context.Context, limit int32) ([]MediaDeleteAsset, error)
	SubtitleBackfill
	// MarkDeleting は active アセットを deleting にする。
	MarkDeleting(ctx context.Context, copyID int64, expectedState string) (bool, error)
	// MarkUntilEncodedDeleting は削除条件を再確認して原本を deleting にする。
	// recordingID の録画に対する削除方針・作り直し要求の書き込みと直列化する。
	// 候補の列挙後に作り直し要求が commit されうるため、直列化した後に削除条件を再確認する。
	// 検査: contracttest.RunMediaDelete の「until-encoded transition waits for and rechecks recording writes」。
	MarkUntilEncodedDeleting(ctx context.Context, recordingID, mediaAssetID, copyID int64) (bool, error)
	// MarkDeleted は deleting アセットを deleted にし、外した encoded の削除要求も同時に消す。
	// 検査: contracttest.RunMediaDelete の「mark deleted clears the removal request」。
	MarkDeleted(ctx context.Context, copyID int64) error
	// RevertToActive は削除条件を再確認し、該当しなくなった deleting アセットを active に戻す。
	// deleted のアセットは戻さない。
	// 配置削除の規則は、この契約を構築した store に束ねる。
	// 検査: contracttest.RunMediaDelete の「revert does not restore a deleted asset」。
	RevertToActive(ctx context.Context, copyID int64, graceCutoff, overlapCutoff time.Time) (bool, error)
}

// PendingCopyReclaim は、公開されないまま猶予を過ぎた pending のコピー行の回収を担う契約である。
// pending は一度も現行のコピーになっていないので、deleting を経由せず、行をロックしたまま key を消す。
type PendingCopyReclaim interface {
	// ListAgedPendingMediaAssetCopies は、before より前に予約された pending の派生物コピーを返す。
	ListAgedPendingMediaAssetCopies(ctx context.Context, before time.Time, limit int32) ([]MediaDeleteAsset, error)
	// ReclaimPendingMediaAssetCopy は pending の行をロックし、まだ before より前の pending なら
	// deleteObject を呼び、成功したら deleted にする。公開が先に active にしていれば何もせず false を返す。
	// 公開の tx は同じ行を更新するので、deleteObject が走る間は active にならない。
	// deleteObject は通常 nil を受け取る。転送元の FS で旧い転送予約を回収するときは、
	// 所有を確認したキーだけを渡す。所有したキーが無い場合も nil ではなく空のスライスを渡す。
	ReclaimPendingMediaAssetCopy(ctx context.Context, copyID int64, before time.Time, deleteObject func(ownedRelPaths []string) error) (bool, error)
}

// SubtitleBackfillItem は、隣の字幕サイドカーをまだ調べていない encoded のコピーである。
type SubtitleBackfillItem struct {
	CopyID      int64
	RecordingID int64
	Profile     string
	RelPath     string
	Generation  int64
	// State はコピーの state（active・pending・deleting・deleted）。
	State string
}

// BackfilledSubtitle は置き場で見つけた字幕サイドカーである。
type BackfilledSubtitle struct {
	RelPath   string
	SizeBytes int64
}

// SubtitleBackfill は、行の無い字幕サイドカーを字幕の行にする一回限りの取り込みの契約である。
// 置き場は、この契約を構築した store に束ねる。
type SubtitleBackfill interface {
	// ListSubtitleBackfillItems は、この置き場の未確認のコピーを、afterCopyID より後から ID 順に返す。
	ListSubtitleBackfillItems(ctx context.Context, afterCopyID int64, limit int32) ([]SubtitleBackfillItem, error)
	// CompleteSubtitleBackfill は item を queue から消す。subtitle が非 nil なら、同じ tx で字幕の論理行と
	// active のコピーを item の世代で書く。パスか (資産, 置き場, 世代) が使用済みなら行を書かず、
	// registered=false を返して item だけを消す。
	CompleteSubtitleBackfill(ctx context.Context, item SubtitleBackfillItem, subtitle *BackfilledSubtitle) (registered bool, err error)
}
