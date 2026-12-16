/**
 * 一覧の行のように小さく出すサムネイルの srcset を組み立てる。
 * 行専用の版（192×108 以内）と小さい版（672×378 以内）を幅の記述子で並べ、
 * ブラウザが表示幅と画面の密度から足りる方を選ぶ。高密度の画面では小さい版を読むので、行専用の版でぼやけない。
 * URL はサーバーが返したものだけを使い、組み立てない。
 */
export const XSMALL_THUMBNAIL_WIDTH = 192
export const SMALL_THUMBNAIL_WIDTH = 672

export function rowThumbnailSrcSet(urls: { thumbnailXsmallUrl: string; thumbnailSmallUrl: string }): string {
  return `${urls.thumbnailXsmallUrl} ${XSMALL_THUMBNAIL_WIDTH}w, ${urls.thumbnailSmallUrl} ${SMALL_THUMBNAIL_WIDTH}w`
}
