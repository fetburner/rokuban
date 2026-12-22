package store

import (
	"context"
	"time"
)

// StorageSync はファイルシステムから観測したストレージ容量を表す。
type StorageSync struct {
	// Store は観測した置き場の名前（storage_sync.store）。
	Store          string
	Root           string
	Path           string
	TotalBytes     int64
	UsedBytes      int64
	AvailableBytes int64
	ObservedAt     time.Time
}

// StorageWritesSinceObservation は、置き場の原本の root（media）の最新の観測の後に Rokuban が
// その置き場へ書いた量と消した量の差（バイト）を表す。満杯見込みが、止まった観測を補うのに使う。
//
// 数えるのは media_asset_copies の行の時刻と、論理資産の size_bytes だけである。
//   - 書いた量: created_at が観測より後で、pending でないコピー。ingest・encode・転送の公開を含む
//   - 消した量: deleted_at が観測より後のコピー
//
// created_at は、コピーが active になった時刻である。ingest は原本を書き終えてから active の行を作り、
// encode の公開と転送は pending を active にする文で created_at を書き直す。
//
// 観測と同じ時刻の行は観測に入っているとみなして数えない（境界は「観測より後」の厳密な不等号）。
// 観測の時刻もコピーの時刻も DB の時計で書くので、同じ時計で比べる。
//
// 書き途中のコピーは、どの時点で数えるかがずれる。ずれは書き途中のコピーの大きさの分だけ起きる。
//   - 観測の前に書き始め、観測の後に active にしたコピーは、全量を書いた量に数える。
//     観測に入っていた書き途中の分を二重に引くので、早めの警告に振れる（ingest の temp・転送の pending）
//   - いま書いている pending のコピーは数えない。遅めの警告に振れる
//   - 観測の前から pending で、観測の後に捨てたコピーは、全量を消した量に数える。
//     pending から消えたかは行に残らないので、観測に入っていなかった分まで空きに足し、遅めの警告に振れる
//
// 大きさは論理資産の size_bytes で数え、コピーの世代ごとの大きさは見ない。
type StorageWritesSinceObservation struct {
	Store string
	// ObservedAt は差の起点にした観測の時刻（storage_sync の root = 'media' の observed_at）。
	ObservedAt time.Time
	// NetBytes は書いた量から消した量を引いた値。消した量の方が多ければ負になる。
	NetBytes int64
}

// StorageObservationInput は storage_sync に保存する 1 root の観測値を表す。
type StorageObservationInput struct {
	Root           string
	Path           string
	TotalBytes     int64
	UsedBytes      int64
	AvailableBytes int64
}

// OrphanFile はファイルシステム上にあるが、この置き場の media_asset_copies に無いパスを表す。
type OrphanFile struct {
	RelPath   string
	FirstSeen time.Time
}

// ActiveMediaAsset は実体無しの監査対象になる active コピーと論理資産の属性を表す。
type ActiveMediaAsset struct {
	// ID は物理コピー行の ID。
	ID           int64
	MediaAssetID int64
	RecordingID  int64
	RelPath      string
	Kind         string
}

// AgedMissingMediaAsset は一定期間見つからない active コピーを表す。
type AgedMissingMediaAsset struct {
	// ID は物理コピー行の ID。
	ID           int64
	MediaAssetID int64
	RecordingID  int64
	RelPath      string
	Kind         string
	FirstSeen    time.Time
}

// StorageObservation はストレージ容量と孤児・実体無し監査の永続化契約である。
type StorageObservation interface {
	// DeleteStorageSyncExcept は今回の config が要求しない root の観測行を削除する。
	DeleteStorageSyncExcept(ctx context.Context, roots []string) error
	// UpsertStorageSync は 1 root の最新観測値を保存する。
	UpsertStorageSync(ctx context.Context, observation StorageObservationInput) error
	// ListStorageSync は現在の root 別観測値を返す。
	ListStorageSync(ctx context.Context) ([]StorageSync, error)
	// ListStorageWritesSinceObservation は、原本の root を観測した置き場ごとに、観測の後の書き込みの差を返す。
	// 置き場名を持たない読み取りは全置き場を返す（ListStorageSync と同じ）。読み取りだけで、何も書かない。
	// 検査: contracttest.RunStorageWritesSinceObservation。
	ListStorageWritesSinceObservation(ctx context.Context) ([]StorageWritesSinceObservation, error)
	// ListAllMediaAssetRelPaths は孤児との差集合に使う、この置き場の全コピーのパスを返す。
	// 状態に関係なく全コピーを返し、パスは sites/{site}/ の接頭辞と thumbnails/ などの予約名前空間を含めたまま返す。
	// 検査: contracttest.RunMedia の「audit lists every media asset path including reserved namespaces」（deleted のコピーを含むことを検査する。deleting のコピーを含むことは契約テストでは未検証）。
	ListAllMediaAssetRelPaths(ctx context.Context) ([]string, error)
	// UpsertOrphanFile は孤児候補を記録し、既存候補の first_seen を保持する。
	UpsertOrphanFile(ctx context.Context, relPath string) error
	// DeleteOrphanFile は解消した孤児候補を消す。
	DeleteOrphanFile(ctx context.Context, relPath string) error
	// GetMediaAssetTransferProgressWriterGeneration は、コピーの転送進捗に記録された書き手の世代を返す。行が無ければ ok=false。
	// 孤児の転送 temp が引き継がれないかを、世代で判定するために使う。
	GetMediaAssetTransferProgressWriterGeneration(ctx context.Context, copyID int64) (generation int64, ok bool, err error)
	// ListAllOrphanFiles は記録中の孤児候補を返す。
	ListAllOrphanFiles(ctx context.Context) ([]OrphanFile, error)
	// ListAgedOrphanFiles は指定期間より前から記録されている孤児候補を返す。
	// 経過時間は候補を書いた DB の時計で比べる。
	// 検査: contracttest.RunMedia の「orphan ageing compares against the database clock」と、mysqlstore の TestMediaAgeingUsesDatabaseClock（DB の時計を固定して取り違えを検出）。
	ListAgedOrphanFiles(ctx context.Context, age time.Duration) ([]string, error)
	// ListActiveMediaAssets は実体無しの差集合に使う、この置き場の全 active コピーを返す。
	ListActiveMediaAssets(ctx context.Context) ([]ActiveMediaAsset, error)
	// UpsertMissingMediaAsset は実体無し候補を記録し、既存候補の first_seen を保持する。
	UpsertMissingMediaAsset(ctx context.Context, copyID int64) error
	// DeleteMissingMediaAsset は実体が再び観測された候補を消す。
	DeleteMissingMediaAsset(ctx context.Context, copyID int64) error
	// ListAllMissingMediaAssetIDs は記録中の実体無し候補 ID を返す。
	ListAllMissingMediaAssetIDs(ctx context.Context) ([]int64, error)
	// ListAgedMissingMediaAssets は指定期間より前から見つからない active コピーを返す。
	// 経過時間は候補を書いた DB の時計で比べる。
	// 検査: contracttest.RunMedia の「missing asset ageing compares against the database clock」と、mysqlstore の TestMediaAgeingUsesDatabaseClock（DB の時計を固定して取り違えを検出）。
	ListAgedMissingMediaAssets(ctx context.Context, age time.Duration) ([]AgedMissingMediaAsset, error)
}

// StorageSyncReader は置き場ごと・root ごとの最後の観測時刻を読む契約である。
// 書き込みは StorageObservation が持つ。監視の読み取りだけを切り出す。
type StorageSyncReader interface {
	// ListStorageSync は全置き場の root 別観測値を返す。
	ListStorageSync(ctx context.Context) ([]StorageSync, error)
}
