package main

import (
	"context"
	"fmt"
	"io"

	"github.com/spf13/cobra"

	"github.com/fetburner/rokuban/internal/catalog"
	"github.com/fetburner/rokuban/internal/store"
)

// newRescueCmd は `rokuban rescue` サブコマンドを作る（M3-9 / issue #71）。
//
// --store で選んだ FS 置き場の catalog/ の最新 catalog JSON を読み、コアメタデータ
// （rules / recordings / media_assets / drop_stats / drop_positions / media_asset_ts_scans / media_asset_clock_anchors /
// media_asset_video_starts / program_intents /
// program_overrides）を DB に冪等 upsert する。catalog が無ければ storage を走査し、
// `sites/{site}/` 前置を持つ認識可能な動画ファイルを素の asset として in-place 登録する。
func newRescueCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "rescue",
		Short: "catalog からコアメタデータを DB に復元する",
		Long: `--store で選んだ FS 置き場の catalog/ 配下の最新 catalog JSON を読み、ルール・録画・
media_assets・原本 TS 計測記録・ドロップ統計・手動意図/上書きを Postgres に冪等 upsert する
（docs/storage.md §8、災害復旧）。

catalog が無ければ同じ置き場の root を走査し、sites/{site}/ 前置を持つ TS / M2TS /
MP4 / MKV / WebM を既存位置のまま素の asset として登録する。前置の無いファイルは
登録しない。再実行しても増殖しない。`,
		RunE: func(cmd *cobra.Command, args []string) error {
			cfg, err := loadConfig(cmd)
			if err != nil {
				return err
			}

			storeName, root, err := resolveCommandStore(cmd, cfg.Storage)
			if err != nil {
				return err
			}

			ctx := cmd.Context()
			// 単発 CLI コマンドは特定のロールを担わないので roles は渡さない
			// （pgxpool の既定の MaxConns がそのまま使われる。issue #90）。
			pool, err := openDB(ctx, cfg, nil, 0, 0)
			if err != nil {
				return err
			}
			defer pool.Close()

			siteNames := registryNames(cfg.Registry())
			return runRescue(ctx, pool.Catalog(siteNames, storeName), pool.MediaInStoreWithoutPolicy(storeName), root, storeName, siteNames, cmd.OutOrStdout())
		},
	}
	addCommandStoreFlag(cmd)
	return cmd
}

// runRescue は catalog 復元の本体。cobra の RunE は配線に留め、DB / ファイル
// 操作はここに閉じ込める（runEnqueue と同じ切り出し）。
//
// storeName は解決済みの FS 置き場名で、root の目印との照合と RescueLatest に使う。
//
// registrySites は `mirakcs:` レジストリの site 名一覧
// （catalog.RescueLatest 参照。ストレージ走査で見つけた sites/{site}/ 前置の
// site がタイポかどうかの判定に使う）。
func runRescue(ctx context.Context, catalogStore store.Catalog, mediaPublish store.MediaPublish, mediaDir, storeName string, registrySites []string, out io.Writer) error {
	result, err := catalog.RescueLatest(ctx, catalogStore, mediaPublish, mediaDir, storeName, registrySites)
	if err != nil {
		return err
	}

	if result.CatalogPath == "" {
		// 「catalog が 1 つも無い」と「あったが全部不完全だった」を区別して出す。
		if len(result.RejectedSnapshots) > 0 {
			_, _ = fmt.Fprintln(out, "rescued by scanning media_dir (no complete catalog generation)")
		} else {
			_, _ = fmt.Fprintln(out, "rescued by scanning media_dir (catalog not found)")
		}
	} else {
		_, _ = fmt.Fprintf(out, "rescued from %s\n", result.CatalogPath)
	}
	// 「最新に見えたものを飛ばした」ことは黙って成功させない（docs/storage.md §8）。
	for _, r := range result.RejectedSnapshots {
		_, _ = fmt.Fprintf(out, "  skipped incomplete generation %s: %s\n", r.Name, r.Reason)
	}
	_, _ = fmt.Fprintf(out, "  rules:                %d\n", result.Rules)
	_, _ = fmt.Fprintf(out, "  recordings:           %d\n", result.Recordings)
	_, _ = fmt.Fprintf(out, "  recording_watched:    %d\n", result.RecordingWatched)
	_, _ = fmt.Fprintf(out, "  media_assets:         %d\n", result.MediaAssets)
	_, _ = fmt.Fprintf(out, "  drop_stats:           %d\n", result.DropStats)
	_, _ = fmt.Fprintf(out, "  drop_positions:       %d\n", result.DropPositions)
	_, _ = fmt.Fprintf(out, "  media_asset_ts_scans: %d\n", result.MediaAssetTSScans)
	_, _ = fmt.Fprintf(out, "  media_asset_clock_anchors: %d\n", result.MediaAssetClockAnchors)
	_, _ = fmt.Fprintf(out, "  media_asset_video_starts:  %d\n", result.MediaAssetVideoStarts)
	_, _ = fmt.Fprintf(out, "  program_snapshots:    %d\n", result.ProgramSnapshots)
	_, _ = fmt.Fprintf(out, "  program_intents:      %d\n", result.ProgramIntents)
	_, _ = fmt.Fprintf(out, "  program_overrides:    %d\n", result.ProgramOverrides)
	// ユーザーが手で置いたチャプターは自動検出で作り直せない。目に触れる位置に出す。
	_, _ = fmt.Fprintf(out, "  chapter_ownerships:   %d\n", result.RecordingChapterOwnerships)
	_, _ = fmt.Fprintf(out, "  chapter_spans:        %d\n", result.RecordingChapterSpans)
	// 落とした行は黙って切り捨てない。永続資産は復元できているので rescue 自体は
	// 成功だが、ダンプが壊れている事実は運用者に伝える。
	if result.SkippedProgramSnapshots > 0 {
		_, _ = fmt.Fprintf(out,
			"  warning: skipped %d program_snapshots the database would reject "+
				"(and %d program_intents / %d program_overrides that referenced them)\n",
			result.SkippedProgramSnapshots, result.SkippedProgramIntents, result.SkippedProgramOverrides)
	}
	if result.MissingMediaFiles > 0 {
		_, _ = fmt.Fprintf(out, "  warning: %d media file(s) missing; not restored as active\n", result.MissingMediaFiles)
	}
	// このファイルは登録されなかった --- 台帳が知らないままなので、後で孤児回収の
	// エイジングを経て黙って削除される。件数だけでも運用者の目に触れるサマリに出す
	// （slog の Warn は運用者が見ているとは限らない）。
	if result.SkippedFilesWithoutSitePrefix > 0 {
		_, _ = fmt.Fprintf(out,
			"  warning: skipped %d file(s) without a sites/{site}/ prefix (site could not be inferred; not registered)\n",
			result.SkippedFilesWithoutSitePrefix)
	}
	if result.SkippedConflictingFiles > 0 {
		_, _ = fmt.Fprintf(out,
			"  warning: skipped %d file(s) that conflict with an existing media asset (not registered; see the log)\n",
			result.SkippedConflictingFiles)
	}
	if result.SkippedTombstonedFiles > 0 {
		_, _ = fmt.Fprintf(out,
			"  warning: %d file(s) use a deleted path tombstone; move or rename the file to register again\n",
			result.SkippedTombstonedFiles)
	}
	return nil
}
