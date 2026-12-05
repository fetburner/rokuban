import type { PlaybackMode } from '@/lib/playback-mode'

/** PlaybackSessionIdentity は 1 つの再生セッション（ライブの probe と hls.js、録画の player）の寿命を同定する。 */
export type PlaybackSessionIdentity = {
  mode: PlaybackMode
  site: string
  networkId?: number
  serviceId?: number
  recordingId?: number
  sourceUrl: string
  retryGeneration: number
  startPositionSeconds?: number
}

/** createPlaybackSessionKey は媒体の出所と再試行世代を含むセッション鍵を返す。 */
export function createPlaybackSessionKey(identity: PlaybackSessionIdentity): string {
  return JSON.stringify([
    identity.mode,
    identity.site,
    identity.networkId ?? null,
    identity.serviceId ?? null,
    identity.recordingId ?? null,
    identity.sourceUrl,
    identity.retryGeneration,
    identity.startPositionSeconds ?? null,
  ])
}
