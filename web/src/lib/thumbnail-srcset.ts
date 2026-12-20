/**
 * 一覧の行のように小さく出すサムネイルの srcset を組み立てる。
 * 行専用の版（256×144 以内）と小さい版（672×378 以内）を幅の記述子で並べ、
 * ブラウザが表示幅と画面の密度から足りる方を選ぶ。高密度の画面では小さい版を読むので、行専用の版でぼやけない。
 * URL はサーバーが返したものだけを使い、組み立てない。
 */
export const XSMALL_THUMBNAIL_WIDTH = 256
export const SMALL_THUMBNAIL_WIDTH = 672
/**
 * 本体のサムネイルの幅。本体は録画のコマを正方形の画素に直したもので、地デジ・BS のハイビジョンでは 1920 になる。
 * SD の録画ではこれより小さいが、宣言が大きめでも、ブラウザが本体を選ぶ画面が広くなるだけで表示は崩れない。
 */
export const FULL_THUMBNAIL_WIDTH = 1920

export function rowThumbnailSrcSet(urls: { thumbnailXsmallUrl: string; thumbnailSmallUrl: string }): string {
  return `${urls.thumbnailXsmallUrl} ${XSMALL_THUMBNAIL_WIDTH}w, ${urls.thumbnailSmallUrl} ${SMALL_THUMBNAIL_WIDTH}w`
}

/**
 * ホームの主画像の srcset を組み立てる。小さい版（672×378 以内）と本体を幅の記述子で並べ、
 * 表示幅 × 画面の密度が小さい版で足りるときだけ小さい版を読ませる。
 */
export function heroThumbnailSrcSet(urls: { thumbnailSmallUrl: string; thumbnailUrl: string }): string {
  return `${urls.thumbnailSmallUrl} ${SMALL_THUMBNAIL_WIDTH}w, ${urls.thumbnailUrl} ${FULL_THUMBNAIL_WIDTH}w`
}

/**
 * ホームの主画像の表示幅。md 以上は横並びで最大 64rem、それ未満は画面の幅いっぱいに出す
 * （home-watch.tsx の主画像のクラス）。md 以上の幅は列の割合より大きめに見積もる。小さく見積もると
 * 小さい版を選んで引き伸ばすが、大きめなら本体を選ぶだけで済む。
 */
export const HERO_THUMBNAIL_SIZES = '(min-width: 768px) min(64rem, 70vw), 100vw'
