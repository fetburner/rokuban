package store

import "github.com/fetburner/rokuban/internal/sitename"

// DefaultSite は site が空のときに解決される既定のサイト名。
//
// 値の定義は internal/sitename にある（唯一の出所）。ここは既存の利用者（api・watcher など）を
// 動かさないための別名として残す。
const DefaultSite = sitename.Default

// 録画ステータス。mirakc の RecordInfo.Status と recordings の CHECK 制約で使う。
// store の録画観測（RecordObservation.Status）が取る値でもある。
const (
	RecordingStatusRecording = "recording"
	RecordingStatusFinished  = "finished"
	RecordingStatusCanceled  = "canceled"
	RecordingStatusFailed    = "failed"
)

// メディアアセット種別。store の契約でメディアアセットの Kind が取る値（InPlaceAsset.Kind、MediaDeleteAsset.Kind など）。
const (
	AssetKindOriginal  = "original"
	AssetKindEncoded   = "encoded"
	AssetKindThumbnail = "thumbnail"
	AssetKindSeekTiles = "seek_tiles"
	// AssetKindThumbSmall は一覧・カード用の小さいサムネイル。本体サムネイルと同じコマを縮小したもの。
	AssetKindThumbSmall = "thumb_sm"
	// AssetKindThumbXSmall は一覧の行用の、さらに小さいサムネイル。thumb_sm と同じジョブが同じコマから作る。
	AssetKindThumbXSmall = "thumb_xs"
	// AssetKindSubtitle は encoded に添える WebVTT 字幕。profile は元の encoded と同じで、
	// derived_generation が一致する encoded がある間だけ現行である。
	AssetKindSubtitle = "subtitle"
)

// IsSmallThumbnailKind は kind が本体サムネイルを縮小した小さい版（thumb_sm か thumb_xs）なら true を返す。
func IsSmallThumbnailKind(kind string) bool {
	return kind == AssetKindThumbSmall || kind == AssetKindThumbXSmall
}
