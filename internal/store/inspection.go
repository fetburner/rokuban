package store

import (
	"context"
	"time"
)

// TSInspectionVersion は TS の検査の版。版 2 で放送時刻のアンカーと先頭の映像 PTS を
// 採るようになった。版を上げると、原本が残る録画は読み直しの候補になる。view
// current_inspected_originals の 'ts' の必要版と一致させる
// （contracttest.RunTSScan の「a completion of an older inspection version is not current」）。
const TSInspectionVersion = 2

// TSClockAnchorInspectionVersion は放送時刻のアンカーと先頭の映像 PTS を採り始めた版。
// この版以上の検査の完了にアンカー（先頭 PTS）の行が無ければ「観測しなかった」を意味し、
// それより古い完了は何も述べていない。catalog の復元がこの区別で残りの行を消すかを決める。
// TSInspectionVersion を上げても、この値は変えない。
const TSClockAnchorInspectionVersion = 2

// ClockAnchor は放送時刻と録画内の位置を結ぶ 1 点の観測値（media_asset_clock_anchors）。
type ClockAnchor struct {
	JSTTime          time.Time
	PCRBase          int64
	ElapsedMs        int64
	PCRInvalidAtByte *int64
}

// TSDetails は TS の検査が 1 つの原本から採る詳細。
type TSDetails struct {
	Stats     []RecordingDropStat
	Positions []RecordingDropPosition
	// ClockAnchor は有効な TOT と PCR の組を観測しなければ nil。
	ClockAnchor *ClockAnchor
	// VideoStartPTS は映像 PES が無ければ nil。
	VideoStartPTS *int64
}

// InspectionSource is the active original selected for inspection. It carries the
// content revision read at selection time so the committer can recheck that the
// file was not replaced while it was being read.
type InspectionSource struct {
	MediaAsset
	ContentRevision int64
}

// InspectionCatalog selects originals that have no current inspection.
//
// "Current" means a media_asset_inspections row whose content revision and size
// match the original. The row records which inspector completed the inspection;
// only the inspector that recognizes the bytes returns details, so an original
// whose format has no inspector stays a candidate and is never deletable.
type InspectionCatalog interface {
	// GetActiveOriginalForInspection は検査が必要な active 原本を返す。対象が無ければ ErrNotFound を返す。
	GetActiveOriginalForInspection(ctx context.Context, recordingID int64) (InspectionSource, error)
	// ListMissingInspectionRecordings は現在の検査記録が無い active 原本をページ単位で返す。
	ListMissingInspectionRecordings(ctx context.Context, afterRecordingID int64, limit int32) ([]int64, error)
}

// TSInspection is the TS adapter's persistence contract: the shared selection and
// the atomic write of drop statistics plus the completion record.
type TSInspection interface {
	InspectionCatalog
	// CommitTSInspection は inspector の詳細行と計測記録を 1 tx で置き換える。
	// 計測記録の版は TSInspectionVersion を書く。
	// 原本の削除・内容変更と直列化してから、原本が active のままか、内容のリビジョンとサイズが読み出し時と同じかを再確認する。
	// 対象が無効か読み出し時から変わっていれば false, nil を返し、何も書かない。
	// 途中の書き込みが失敗したら、以前の詳細行と計測記録が残る。
	// 検査: contracttest.RunTSScan の「replaces statistics and marker together」（サイズ変化で置き換えない）、
	// 「rechecks active state after waiting for the asset lock」、「rolls back statistics and marker after a failed replacement」。
	// 内容変更との直列化とリビジョンの再確認は、契約テストでは未検証。
	CommitTSInspection(ctx context.Context, source InspectionSource, inspector string, scannedSizeBytes int64, details TSDetails) (bool, error)
}
