package catalog

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/inplace"
	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/reservation"
	"github.com/fetburner/rokuban/internal/store"
)

// statRescueCandidate allows tests to pause between walk observation and registration.
var statRescueCandidate = os.Lstat

// rescueStorage は catalog が 1 世代も残っていないときに、認識可能な動画ファイルをスキャンする。
// 各ファイルは 1 件の recording になり、既知の事実は意図的に相対パス・ファイル名・サイズ・mtime
// のみに絞られる。`catalog/` は決してスキャンしない: catalog の世代はメタデータであり、
// media asset ではないため。`sites/` は SkipDir にしない（walk 対象。原本の名前空間で、
// site 付きで走査する対象そのもの。docs/storage/contract.md §「原本の sites/{site}/ 前置」）。
//
// `sites/{site}/` 前置を持つファイルだけを復元する。前置の site は
// classifySiteForRescuedFile が決め、registrySites は `mirakcs:` レジストリの
// site 名一覧（typo/ゴミディレクトリの検出用）である。
//
// 前置の無いファイルは site を決められないため登録せず、ファイルごとに Warn を
// 1 回出す。レジストリに無い site を持つ前置は復元を続け、site ごとに 1 回だけ
// Warn する。
//
// storeName は走査対象 root の置き場名であり、登録直前にも root の目印と照合する。
//
// 相対パスのロックは inplace.Register が取り、ファイルの再確認から
// RegisterInPlace の commit まで保持する。
func rescueStorage(ctx context.Context, mediaPublish store.MediaPublish, mediaDir, storeName string, registrySites []string) (*RescueResult, error) {
	realMediaDir, err := filepath.EvalSymlinks(mediaDir)
	if err != nil {
		return nil, fmt.Errorf("resolving media_dir symlinks for rescue: %w", err)
	}

	result := &RescueResult{}
	catalogDir := filepath.Clean(Dir(realMediaDir))
	unknownSiteCounts := map[string]int{}

	err = filepath.WalkDir(realMediaDir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			if filepath.Clean(path) == catalogDir || filepath.Clean(path) == filepath.Join(realMediaDir, mediapath.MediaRelPathLockDirName) {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		// ingest のプロセス死で残った record 固有 temp は孤児回収の対象であり、
		// catalog 無し rescue では original に昇格させない。拡張子だけで判定
		// すると、将来の命名変更や basename に複数のドットがある場合に
		// 一時ファイルが救済される余地が残る。
		if mediapath.IsIngestTempFile(entry.Name()) {
			return nil
		}
		if mediapath.IsStorageTransferTempFile(entry.Name()) || mediapath.IsStorageTransferCheckpointFile(entry.Name()) {
			return nil
		}
		if mediapath.IsMediaRelPathLockFile(entry.Name()) {
			return nil
		}
		if mediapath.IsEncodeTempFile(entry.Name()) {
			return nil
		}
		if mediapath.IsGeneratedAssetTempFile(entry.Name()) {
			return nil
		}

		kind, profile, ok := rescueAssetKind(entry.Name())
		if !ok {
			return nil
		}
		info, err := statRescueCandidate(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("stating rescue candidate %q: %w", path, err)
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		relPath, err := filepath.Rel(realMediaDir, path)
		if err != nil {
			return fmt.Errorf("making rescue path relative for %q: %w", path, err)
		}
		relPath = filepath.ToSlash(relPath)

		fileSite, unknownSite := classifySiteForRescuedFile(relPath, registrySites)
		if fileSite == "" {
			slog.Warn("rescue: skipping file without a sites/{site}/ prefix; site cannot be inferred",
				"rel_path", relPath)
			result.SkippedFilesWithoutSitePrefix++
			return nil
		}
		if err := mediapath.RequireStoreMarker(realMediaDir, storeName); err != nil {
			return fmt.Errorf("checking media store marker before registering rescue candidate %q: %w", relPath, err)
		}

		networkID, serviceID, eventID := syntheticBroadcastIdentity(relPath)
		at := info.ModTime().UTC()
		title := strings.TrimSuffix(filepath.Base(relPath), filepath.Ext(relPath))
		if title == "" {
			title = relPath
		}
		assets, err := rescueAssets(path, relPath, kind, profile)
		if err != nil {
			return err
		}
		input := inplace.Input{
			Recording: store.InPlaceRecording{
				// ストレージ再スキャンには予約も program_intents も残っていない。
				// ユーザーの明示的な意図を示す材料が無いので manual ではなく
				// unattributed として永続化する。
				Source:    reservation.SourceUnattributed,
				Site:      fileSite,
				NetworkID: networkID, ServiceID: serviceID, EventID: eventID,
				ServiceName: "Recovered file (metadata unavailable)",
				// recordings.channel_type には現状 unknown 値が無い。負の synthetic identity と
				// 明示的な service/channel ラベルにより、このプレースホルダーが実際の EPG
				// メタデータと誤認されることを防いでいる。
				ChannelType:    "GR",
				Channel:        "unknown",
				Title:          title,
				ProgramStartAt: at,
				Status:         store.RecordingStatusFinished,
				StartedAt:      &at,
				EndedAt:        &at,
			},
			Assets: assets,
		}
		registered, err := registerRescued(ctx, mediaPublish, realMediaDir, input)
		if errors.Is(err, os.ErrNotExist) {
			// The walk observation is a hint; Register checks the file again before publishing.
			result.MissingMediaFiles++
			return nil
		}
		if errors.Is(err, store.ErrConflict) {
			// 既に台帳にある資産と両立しない（tombstone・生きたコピー・世代違い・ごみ箱の録画）。
			// このファイルだけを飛ばし、残りの走査を続ける。
			if errors.Is(err, store.ErrInPlacePathTombstoned) {
				result.SkippedTombstonedFiles++
			}
			slog.Warn("rescue: skipping file that conflicts with an existing media asset",
				"rel_path", relPath, "err", err)
			result.SkippedConflictingFiles++
			return nil
		}
		if err != nil {
			return fmt.Errorf("registering rescue candidate %q: %w", relPath, err)
		}
		result.Recordings++
		result.MediaAssets += registered
		// 登録が成功した後でだけ数える --- 途中で失敗したファイルまで
		// summary の count に含めると、実際に復元できた件数と log の
		// count が食い違う。
		if unknownSite {
			unknownSiteCounts[fileSite]++
		}
		return nil
	})

	// site の内訳は walk が最後まで終わらなかった run でこそ運用者が読みたい
	// （何が起きて途中で止まったかの手がかりになる）ので、エラーで return する
	// 前に必ず出す。
	for _, site := range slices.Sorted(maps.Keys(unknownSiteCounts)) {
		slog.Warn("rescue: recovered files under a sites/ prefix that is not in the mirakc registry; using it anyway",
			"site", site, "count", unknownSiteCounts[site])
	}
	if err != nil {
		return nil, fmt.Errorf("scanning media_dir for rescue: %w", err)
	}
	return result, nil
}

// rescueAssets は走査で見つけた 1 ファイルから登録する資産を返す。先頭がそのファイルで、encoded の隣に
// 字幕の .vtt があれば続けて字幕を返す。catalog の無い rescue は名前から台帳を組み直すので、
// ここでだけ隣のパスを調べる。
func rescueAssets(path, relPath, kind string, profile *string) ([]inplace.Asset, error) {
	assets := []inplace.Asset{{Kind: kind, Profile: profile, RelPath: relPath}}
	if kind != store.AssetKindEncoded {
		return assets, nil
	}
	sidecarPath, err := mediapath.SubtitleSibling(path)
	if err != nil {
		return nil, fmt.Errorf("deriving rescue subtitle path of %q: %w", path, err)
	}
	info, err := os.Lstat(sidecarPath)
	if errors.Is(err, os.ErrNotExist) {
		return assets, nil
	}
	if err != nil {
		return nil, fmt.Errorf("stating rescue subtitle %q: %w", sidecarPath, err)
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return assets, nil
	}
	sidecarRelPath, err := mediapath.SubtitleSibling(relPath)
	if err != nil {
		return nil, fmt.Errorf("deriving rescue subtitle key of %q: %w", relPath, err)
	}
	return append(assets, inplace.Asset{Kind: store.AssetKindSubtitle, Profile: profile, RelPath: sidecarRelPath}), nil
}

// registerRescued は input を登録し、登録した資産の数を返す。
func registerRescued(ctx context.Context, mediaPublish store.MediaPublish, mediaDir string, input inplace.Input) (int, error) {
	_, err := inplace.Register(ctx, mediaPublish, mediaDir, input)
	if errors.Is(err, store.ErrConflict) && len(input.Assets) > 1 {
		// 字幕だけが台帳と両立しないことがある（同じ basename の .mp4 と .mkv は 1 つの .vtt を指す）。
		// 動画は登録する。
		slog.Warn("rescue: registering the video without its subtitle", "rel_path", input.Assets[0].RelPath, "err", err)
		input.Assets = input.Assets[:1]
		_, err = inplace.Register(ctx, mediaPublish, mediaDir, input)
	}
	return len(input.Assets), err
}

func rescueAssetKind(name string) (kind string, profile *string, ok bool) {
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".ts", ".m2ts":
		return store.AssetKindOriginal, nil, true
	case ".mp4", ".mkv", ".webm":
		p := config.RescueEncodedProfilePrefix + strings.TrimPrefix(ext, ".")
		return store.AssetKindEncoded, &p, true
	default:
		return "", nil, false
	}
}

// classifySiteForRescuedFile は走査で見つかったファイルの site を決める。
// 戻り値の site が空なら、ファイルは有効な `sites/{site}/` 前置を持たず、
// rescue では登録できない。unknownSite は site が registrySites に無いことを表す。
//
// prefix の site が registrySites に無ければ typo やゴミディレクトリの疑いがある
// （正規の site は必ずレジストリに載っている）。それでも録画としては復元する。
func classifySiteForRescuedFile(relPath string, registrySites []string) (site string, unknownSite bool) {
	rest, ok := strings.CutPrefix(relPath, mediapath.SiteRelPathPrefix)
	if !ok {
		return "", false
	}
	prefixSite, _, ok := strings.Cut(rest, "/")
	if !ok || prefixSite == "" {
		return "", false
	}
	return prefixSite, !slices.Contains(registrySites, prefixSite)
}

// syntheticBroadcastIdentity は相対パスを安定した負の identity タプルへ写像する。実際の
// 放送 ID は非負であり、93 ビットのハッシュを使うことで、このフォールバック専用の第 2 の
// identity テーブルを追加せずに rescue されたパス同士を分離できる。
func syntheticBroadcastIdentity(relPath string) (networkID, serviceID, eventID int32) {
	sum := sha256.Sum256([]byte(relPath))
	part := func(offset int) int32 {
		return -int32(binary.BigEndian.Uint32(sum[offset:offset+4])&0x3fffffff) - 1
	}
	return part(0), part(4), part(8)
}
