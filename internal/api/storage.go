package api

import (
	"context"
	"fmt"
	"time"
)

// GetStorage はストレージ観測の射影を返す (GET /api/storage、issue #238 M7-5)。
//
// api ロールはファイルシステムに依存しない（不変条件 1）ので、worker が
// storage_sync に書いた最新観測をそのまま読むだけ --- ここではファイルにも
// mirakc にも触れない。
//
// 原本の root（media）の行には、観測の後に Rokuban がその置き場へ書いた量の差
// （writtenBytesSinceObservedAt）を添える。観測が止まっても満杯見込みを出すための値で、
// 観測の行とは別の読み取りで DB のコピーの時刻から導く。2 つの読み取りの間に観測が
// 進んだ置き場は起点が合わないので、その応答では値を省く（古い起点の差を新しい観測に引かせない）。
func (h *Server) GetStorage(ctx context.Context, _ GetStorageRequestObject) (GetStorageResponseObject, error) {
	rows, err := h.storageObservation.ListStorageSync(ctx)
	if err != nil {
		return nil, fmt.Errorf("listing storage sync: %w", err)
	}
	writes, err := h.storageObservation.ListStorageWritesSinceObservation(ctx)
	if err != nil {
		return nil, fmt.Errorf("listing storage writes since observation: %w", err)
	}
	type origin struct {
		observedAt time.Time
		netBytes   int64
	}
	byStore := make(map[string]origin, len(writes))
	for _, w := range writes {
		byStore[w.Store] = origin{observedAt: w.ObservedAt, netBytes: w.NetBytes}
	}

	result := make([]StorageRoot, 0, len(rows))
	for _, r := range rows {
		root := StorageRoot{
			Store:          r.Store,
			Root:           StorageRootRoot(r.Root),
			Path:           r.Path,
			TotalBytes:     r.TotalBytes,
			UsedBytes:      r.UsedBytes,
			AvailableBytes: r.AvailableBytes,
			ObservedAt:     r.ObservedAt,
		}
		if w, ok := byStore[r.Store]; ok && root.Root == Media && w.observedAt.Equal(r.ObservedAt) {
			net := w.netBytes
			root.WrittenBytesSinceObservedAt = &net
		}
		result = append(result, root)
	}
	return GetStorage200JSONResponse(result), nil
}
