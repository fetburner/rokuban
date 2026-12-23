// subtitle_backfill.go は、行の無い字幕サイドカー（encoded の隣の .vtt）を字幕の行にする。
// queue（subtitle_sidecar_backfill）は migration と catalog の復元が積み、ここが空にする。
// ファイルは消さず、書き換えない。

package storagemaint

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
)

// subtitleBackfillPageSize は queue を 1 回に読む件数。
const subtitleBackfillPageSize = 500

// subtitleBackfillBudget は、1 パスで 1 つの置き場の取り込みに使う時間の上限である。調べる件数が多くても、
// 同じジョブの締切の中で削除が進むようにする。残りは次のパスが拾う。
const subtitleBackfillBudget = 2 * time.Minute

// backfillSubtitles は copies の置き場の queue を 1 回なめる。guard は置き場のマウントを確かめる。
// 1 件でも調べ終えられなければ error を返し、残りは次のパスが拾う。budget を使い切ったときは、
// 少なくとも 1 件を調べた後で打ち切って nil を返す。
func backfillSubtitles(ctx context.Context, copies store.SubtitleBackfill, objects objstore.Store, storeName string, guard func(string) error, budget time.Duration) error {
	deadline := time.Now().Add(budget)
	var after int64
	var failed int
	var firstErr error
	for {
		items, err := copies.ListSubtitleBackfillItems(ctx, after, subtitleBackfillPageSize)
		if err != nil {
			return fmt.Errorf("listing subtitle backfill items in store %q: %w", storeName, err)
		}
		for _, item := range items {
			after = item.CopyID
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err := backfillSubtitle(ctx, copies, objects, item, guard); err != nil {
				failed++
				if firstErr == nil {
					firstErr = err
				}
				slog.Warn("delete_reconcile: could not check the subtitle sidecar; retrying next pass",
					"store", storeName, "media_asset_copy_id", item.CopyID, "rel_path", item.RelPath, "err", err)
			}
			if !time.Now().Before(deadline) {
				slog.Info("delete_reconcile: stopped checking subtitle sidecars for this pass; continuing next pass",
					"store", storeName, "after_media_asset_copy_id", after)
				return backfillError(storeName, failed, firstErr)
			}
		}
		if len(items) < subtitleBackfillPageSize {
			break
		}
	}
	return backfillError(storeName, failed, firstErr)
}

// backfillError は調べ終えられなかった件数をまとめた error を返す。無ければ nil。
func backfillError(storeName string, failed int, firstErr error) error {
	if failed == 0 {
		return nil
	}
	return fmt.Errorf("backfilling subtitles in store %q: %d items failed: %w", storeName, failed, firstErr)
}

// backfillSubtitle は 1 コピーの隣の字幕を調べ、結果が決まれば queue から消す。
//
// サイドカーが無いと言えるのは、本体が同じ置き場に見えるときだけである。本体も見えないときは
// 置き場の不調と区別できないので、queue に残して次のパスで調べ直す。
func backfillSubtitle(ctx context.Context, copies store.SubtitleBackfill, objects objstore.Store, item store.SubtitleBackfillItem, guard func(string) error) error {
	complete := func(subtitle *store.BackfilledSubtitle) error {
		registered, err := copies.CompleteSubtitleBackfill(ctx, item, subtitle)
		if err != nil {
			return err
		}
		if registered {
			slog.Info("delete_reconcile: registered an existing subtitle sidecar",
				"recording_id", item.RecordingID, "profile", item.Profile, "rel_path", subtitle.RelPath)
		} else if subtitle != nil {
			slog.Warn("delete_reconcile: the subtitle sidecar key is already used by another row; not registering it",
				"recording_id", item.RecordingID, "profile", item.Profile, "rel_path", subtitle.RelPath)
		}
		return nil
	}
	sidecar, err := mediapath.SubtitleSibling(item.RelPath)
	if err != nil {
		return complete(nil)
	}
	if err := guard("checking subtitle sidecar"); err != nil {
		return err
	}
	object, headErr := objects.Head(ctx, sidecar)
	if headErr != nil && !errors.Is(headErr, objstore.ErrNotFound) {
		objstore.RecordError("head", headErr)
		return fmt.Errorf("checking subtitle sidecar %q: %w", sidecar, headErr)
	}
	mainMissing := false
	if headErr != nil && item.State != "deleted" {
		_, mainErr := objects.Head(ctx, item.RelPath)
		if mainErr != nil && !errors.Is(mainErr, objstore.ErrNotFound) {
			objstore.RecordError("head", mainErr)
			return fmt.Errorf("checking encoded object %q: %w", item.RelPath, mainErr)
		}
		mainMissing = mainErr != nil
	}
	// マウントが外れた root は「どのキーも無い」に見えるので、結果を書く前に目印を照合し直す。
	if err := guard("recording subtitle backfill"); err != nil {
		return err
	}
	switch {
	case headErr == nil && object.Size > 0:
		return complete(&store.BackfilledSubtitle{RelPath: sidecar, SizeBytes: object.Size})
	case mainMissing:
		slog.Warn("delete_reconcile: could not check the subtitle sidecar; neither it nor the encoded object is there",
			"media_asset_copy_id", item.CopyID, "rel_path", item.RelPath)
		return nil
	default:
		return complete(nil)
	}
}
