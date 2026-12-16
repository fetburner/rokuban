import { useState } from 'react'

import { cn } from '@/lib/utils'

/**
 * RecordingThumbnail は録画のサムネイルを 16:9 の枠に出す。未生成・404 は静かにプレースホルダーへ落とす。
 * worker が SAR を補正した画像に合わせて 16:9 にする。寸法（幅）は呼び出し側が className で渡す。
 * 録画 id が変わったら失敗状態を捨てるため、呼び出し側は `key` に id を渡す。`src` は API が返す URL（`Recording.media.thumbnailUrl`）を渡す。
 */
export function RecordingThumbnail({
  src,
  srcSet,
  sizes,
  className,
}: {
  src: string
  /** 小さく出すときの候補（`rowThumbnailSrcSet`）。`sizes` と一緒に渡す。 */
  srcSet?: string
  sizes?: string
  className: string
}) {
  const [failed, setFailed] = useState(false)

  return (
    <div className={cn('aspect-video shrink-0 overflow-hidden rounded bg-muted', className)}>
      {!failed ? (
        <img
          src={src}
          srcSet={srcSet}
          sizes={sizes}
          alt=""
          className="size-full object-cover"
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="size-full bg-muted" aria-hidden />
      )}
    </div>
  )
}
