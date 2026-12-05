import { useCallback, useEffect, useRef, type RefObject } from 'react'

/**
 * DISPLAYED_FRAME_MAX_SKEW_SECONDS は、表示フレームの `mediaTime` と再生位置（`currentTime`）の許す差。
 * 差がこれを超えた `mediaTime` は、表示フレームの時刻として信用しない。
 *
 * 正常な再生と一時停止のシークでは、差は 1 フレーム（約 0.033 秒）以内だった（実 Chrome 158、
 * ffmpeg で作った連番のプログレッシブ MPEG-2 を 75 回の通知で測定）。インターレースの実録画 1 本
 * （1440×1080、音声が映像より 0.36 秒先）でも、20 秒の連続再生で `mediaTime` は `currentTime` に
 * 追従した（19.953 / 19.97）。
 *
 * 一方、ffmpeg で作った合成のインターレース MPEG-2 と音声を `zeroAtFirstVideo` で読むと、映像が
 * 17 フレームで止まり（`totalVideoFrames` が増えず、通知も来ない）、一時停止のシークの後は
 * 10 秒以上離れたフレームの `mediaTime` が来た。放送録画一般の性質としては確かめておらず、原因も
 * 未確認である（測定は web/e2e/checks/playback.md）。
 *
 * この値を境界の ms に使うと、保存する境界が再生位置から大きく外れる（永続する値になる）。実録画で
 * 起きなくても、起きたときの被害が大きいので、この差の判定は置いておく。
 */
export const DISPLAYED_FRAME_MAX_SKEW_SECONDS = 0.5

/**
 * useDisplayedFrameSeconds は最後に表示されたフレームの `mediaTime`（秒）を返す関数を返す。
 *
 * `requestVideoFrameCallback` が使えるときだけ、`enabled` の間だけ追う。`seeking` で捨てる
 * （シーク直後の表示フレームは通知が来るまで分からない）。使えない環境では常に null。
 * `currentTime` から `DISPLAYED_FRAME_MAX_SKEW_SECONDS` を超えて離れた値も null（映像が止まった・古い値）。
 * `videoKey` は `<video>` 要素が作り直される単位（画質切替など）。変わったら新しい要素へ張り直す。
 * 録画の `mediaTime` は `currentTime` と同じ録画先頭からの秒なので、そのまま使える。
 */
export function useDisplayedFrameSeconds(
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
  videoKey: unknown,
): () => number | null {
  const mediaTimeRef = useRef<number | null>(null)
  useEffect(() => {
    const video = videoRef.current
    if (!enabled || !video || typeof video.requestVideoFrameCallback !== 'function') return
    let handle = 0
    const onFrame: VideoFrameRequestCallback = (_now, metadata) => {
      mediaTimeRef.current = metadata.mediaTime
      handle = video.requestVideoFrameCallback(onFrame)
    }
    const onSeeking = () => {
      mediaTimeRef.current = null
    }
    handle = video.requestVideoFrameCallback(onFrame)
    video.addEventListener('seeking', onSeeking)
    return () => {
      video.cancelVideoFrameCallback?.(handle)
      video.removeEventListener('seeking', onSeeking)
      mediaTimeRef.current = null
    }
  }, [videoRef, enabled, videoKey])
  return useCallback(() => {
    const mediaTime = mediaTimeRef.current
    const video = videoRef.current
    if (mediaTime === null || !video) return null
    return Math.abs(video.currentTime - mediaTime) > DISPLAYED_FRAME_MAX_SKEW_SECONDS ? null : mediaTime
  }, [videoRef])
}
