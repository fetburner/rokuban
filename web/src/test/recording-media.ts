import type { RecordingMedia } from '@/api/generated'

/**
 * recordingMedia はテスト用の `Recording.media` を作る。
 *
 * URL は実サーバーの形に寄せつつ、**わざと本番と一致しない接尾辞を付ける**
 * （原本・コマは置き場 `takamatsu`、それ以外は `fixture=1`）。コンポーネントが URL を自分で
 * 組み立てると、この値と一致せずテストが落ちる。
 * `encodedAssets` を渡すと、その順にプロファイルごとの URL を作る。
 * `playbackUrl` は原本の TS の URL で、`options.playbackUrl` を真にしたときだけ付ける。
 */
export function recordingMedia(
  id: number,
  encodedAssets: readonly { profile: string }[] = [],
  options: { original?: boolean; playbackUrl?: boolean } = {},
): RecordingMedia {
  const original = options.original ?? true
  return {
    originalUrl: original ? `/api/media/stores/takamatsu/recordings/${id}/file` : undefined,
    frameUrl: original ? `/api/media/stores/takamatsu/recordings/${id}/frame` : undefined,
    // 原本の TS の URL。既定では付けない（付けるかどうかは各テストが決める）。
    playbackUrl: options.playbackUrl ? `/api/media/stores/takamatsu/recordings/${id}/ts/v1` : undefined,
    thumbnailUrl: `/api/media/recordings/${id}/thumbnail?fixture=1`,
    thumbnailSmallUrl: `/api/media/recordings/${id}/thumbnail?size=small&fixture=1`,
    thumbnailXsmallUrl: `/api/media/recordings/${id}/thumbnail?size=xsmall&fixture=1`,
    seekTilesUrl: `/api/media/recordings/${id}/seek-tiles?fixture=1`,
    encoded: encodedAssets.map(({ profile }) => ({
      profile,
      url: `/api/media/recordings/${id}/file?profile=${encodeURIComponent(profile)}&fixture=1`,
      subtitlesUrl: `/api/media/recordings/${id}/file?profile=${encodeURIComponent(profile)}&track=subtitles&fixture=1`,
    })),
  }
}
