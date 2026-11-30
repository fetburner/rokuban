import type { LiveDiagnostics } from '@/lib/live'
import type { HlsLike } from '@/lib/hls-player'

/** readHlsDiagnostics は hls.js 経路の遅延と先読み量を読み取る。 */
export function readHlsDiagnostics(hls: HlsLike): LiveDiagnostics {
  return {
    latencySec: hls.latency > 0 ? hls.latency : null,
    bufferSec:
      hls.mainForwardBufferInfo && Number.isFinite(hls.mainForwardBufferInfo.len)
        ? hls.mainForwardBufferInfo.len
        : null,
  }
}

/** applyHlsAudioTrack は音声選択を現在の HLS track index に適用する。 */
export function applyHlsAudioTrack(hls: HlsLike, index: number): void {
  if (index < hls.audioTracks.length && hls.audioTrack !== index) hls.audioTrack = index
}
