import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { AudioTracks, Mpeg2TsPlayer, Mpeg2TsPlayerOptions } from '@mpeg2toh264/player'
import { createDeinterlacer } from '@/lib/deinterlace'
import {
  createStallTracker,
  liveBufferAheadSeconds,
  liveNeutralError,
  observeStall,
  retryLiveFailure,
  type LiveAudioChoice,
  type LiveDiagnostics,
  type LiveLoadError,
} from '@/lib/live'
import type { PlaybackPositionSession } from '@/lib/use-playback-position'
import type { usePlaybackPosition } from '@/lib/use-playback-position'
import type { usePlaybackRecovery } from '@/lib/use-playback-recovery'

type PlaybackPositionController = ReturnType<typeof usePlaybackPosition>
type PlaybackRecoveryController = ReturnType<typeof usePlaybackRecovery>

/** TsPlayerLike は useTsSession が使う Mpeg2TsPlayer の面。テストは偽の player で差し替える。 */
export type TsPlayerLike = Pick<
  Mpeg2TsPlayer,
  'load' | 'destroy' | 'addEventListener' | 'follow' | 'audio' | 'selectAudio' | 'selectDualMono'
>

/** TsPlayerFactory は player の生成。省略時は `@mpeg2toh264/player` の Mpeg2TsPlayer を動的 import して作る。 */
export type TsPlayerFactory = (
  video: HTMLVideoElement,
  options: Mpeg2TsPlayerOptions,
) => TsPlayerLike | Promise<TsPlayerLike>

type TsSessionRuntime = {
  positionSession: PlaybackPositionSession
  resumePlayback: boolean
}

/**
 * applyTsAudio は音声の選択を player に写す。標準と主は最初の音声、副は二重音声なら
 * 副の側、そうでなければ 2 本目の音声。音声の情報は `audio` イベントで後から届くので、
 * 届くたびに呼び直す。
 */
export function applyTsAudio(
  player: Pick<TsPlayerLike, 'audio' | 'selectAudio' | 'selectDualMono'>,
  choice: LiveAudioChoice | undefined,
): void {
  const info: AudioTracks | null = player.audio
  if (!info) return
  if (info.dualMono) {
    player.selectDualMono(choice === 'sub')
    return
  }
  const [main, sub] = info.available
  if (!main || !sub) return
  player.selectAudio(choice === 'sub' ? sub.pid : main.pid)
}

async function createDefaultPlayer(video: HTMLVideoElement, options: Mpeg2TsPlayerOptions): Promise<TsPlayerLike> {
  // 動的 import にして、再生画面以外の初期バンドルに player を入れない。
  const { Mpeg2TsPlayer: Player } = await import('@mpeg2toh264/player')
  return new Player(video, options)
}

/**
 * useTsSession は放送 TS を再生する player の生存期間（生成・load・音声・follow・破棄）を所有する。
 * 録画の原本と、ライブの中継（`live: true`）の両方を扱う。
 *
 * `url` が空のときは何もしない（録画の再生元がまだ決まっていないとき）。
 *
 * **ライブ（`live: true`）の失敗と終わりは、どれも一度だけ扱う。** player の `error` の後は、同じ URL を
 * 1 回取り直して分類する（`retryLiveFailure`）。中継の応答が終わる（`statechange` の `completed`）と、
 * 先読みを再生し終えた時点で中立のエラーにする。契約では `completed` の後も再生は続きうるので、受けた時点では
 * 止めない。映像が `liveStallTimeoutMs` の間進まないとき（停止中・非表示を除く）も中立のエラーにする。
 * 録画の回復（`handoffRecordingError`）は使わない。
 *
 * ライブは follow を false で作る。契約（`Mpeg2TsPlayerOptions.follow`）では、true は「サーバーにまだ無い先も
 * 変換を続け、バイトを待つ」、false は「その時点の最後のバイトで変換を終える」である。中継の応答は終わったら
 * 伸びないので、待つ理由が無い。
 *
 * follow は player の生成時に渡し、その後の変化は代入だけで反映する（セッションを作り直さない。
 * 作り直すと再生位置がセッションの開始へ戻る）。
 *
 * player の error は文言を読まずに、録画の再生元の回復（`recovery.handoffRecordingError`）へ渡す。
 * 回復の位置と、再生中だったかは、error の前に観測した値を使う。error の後の要素の状態には依存しない。
 * 実 Chrome では、player は error を出す前に video を作り直し、currentTime が 0 に、paused が true に
 * 戻った（観測。player.d.ts と README には書かれていない。測ったのは MEDIA_ERR_DECODE だけ）。
 * error を受けてから読むと、先頭から停止した状態で再生し直す。
 */
export function useTsSession(options: {
  sessionKey: string
  url: string
  recordingId?: number
  /** ライブの中継。失敗・停滞の扱いと計器が変わる（上の doc comment）。 */
  live?: boolean
  videoRef: RefObject<HTMLVideoElement | null>
  position: PlaybackPositionController
  recovery: PlaybackRecoveryController
  audio: LiveAudioChoice | undefined
  /** 入力がまだ伸びる間 true（録画中、または取り込みの pending / transferring）。ライブは false。 */
  follow: boolean
  createPlayer?: TsPlayerFactory
  /** ライブの計器。1 秒ごとに先読みを渡し、再生の終了・張り直しでは null を渡す。 */
  onDiagnostics?: (diagnostics: LiveDiagnostics | null) => void
  onSessionStart: (sessionKey: string) => TsSessionRuntime
  onSessionEnd: (session: TsSessionRuntime, video: HTMLVideoElement | null) => void
  onPositionSettled: (seconds: number) => void
  setMediaPlaying: (playing: boolean) => void
}) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<LiveLoadError | null>(null)
  const currentPlayerRef = useRef<TsPlayerLike | null>(null)
  const audioRef = useRef(options.audio)
  const followRef = useRef(options.follow)
  const seekableRef = useRef(false)
  const renderedSessionKeyRef = useRef(options.sessionKey)
  const {
    audio,
    createPlayer,
    follow,
    live = false,
    position,
    recordingId,
    recovery,
    sessionKey: renderedSessionKey,
    url,
    videoRef,
  } = options
  const reportDiagnostics = useEffectEvent((diagnostics: LiveDiagnostics | null) => {
    options.onDiagnostics?.(diagnostics)
  })

  useLayoutEffect(() => {
    renderedSessionKeyRef.current = renderedSessionKey
  }, [renderedSessionKey])

  const beginSession = useEffectEvent((sessionKey: string) => options.onSessionStart(sessionKey))
  const endSession = useEffectEvent((session: TsSessionRuntime, video: HTMLVideoElement | null) => {
    options.onSessionEnd(session, video)
  })
  const setMediaPlaying = useEffectEvent((playing: boolean) => options.setMediaPlaying(playing))
  const reportPositionSettled = useEffectEvent((seconds: number) => options.onPositionSettled(seconds))
  const finalizeSession = useEffectEvent((sessionKey: string) => position.markFinalized(sessionKey))

  useEffect(() => {
    audioRef.current = audio
    const player = currentPlayerRef.current
    if (player) applyTsAudio(player, audio)
  }, [audio])

  useEffect(() => {
    followRef.current = follow
    const player = currentPlayerRef.current
    if (player) player.follow = follow
    // 入力の長さが分かってから止まったら、録画の終端として確定する。
    if (!follow && seekableRef.current) {
      const sessionKey = renderedSessionKeyRef.current
      if (recovery.isCurrent(sessionKey)) finalizeSession(sessionKey)
    }
  }, [follow, recovery])

  useEffect(() => {
    if (url === '') return undefined
    let cancelled = false
    // 切替の render 後から passive cleanup までの間も旧 listener を止める。
    const sessionKey = renderedSessionKey
    const video = videoRef.current
    const session = beginSession(sessionKey)
    let player: TsPlayerLike | null = null
    let playerDestroyed = false
    let failed = false
    // 中継の応答が終わった（`completed`）。先読みを再生し終えるまでは止めない。
    let inputEnded = false
    const isCurrent = () =>
      !cancelled &&
      !playerDestroyed &&
      renderedSessionKeyRef.current === sessionKey &&
      recovery.isCurrent(sessionKey) &&
      position.isCurrent(session.positionSession)
    const teardown: Array<() => void> = []
    seekableRef.current = false

    // oxlint-disable-next-line react/set-state-in-effect -- each resource session starts a new loading state
    setLoading(true)
    setError(null)

    const destroyPlayer = () => {
      if (!player || playerDestroyed) return
      playerDestroyed = true
      if (currentPlayerRef.current === player) currentPlayerRef.current = null
      player.destroy()
    }

    const markLoaded = () => {
      if (isCurrent()) position.markMetadataLoaded(sessionKey)
    }
    // 実 Chrome では、MEDIA_ERR_DECODE の後に要素の currentTime が 0 に、readyState が 0 に戻った（観測）。
    // error を受けた時点で読むと 0:00 から復帰してしまうので、readyState > 0 の間に観測した位置を覚えておく。
    // 再生中だったかも同じ観測で覚える。同じ観測で paused が true に戻っていたので、error の後で読むと
    // 再生中でも停止中に見える。この観測に依存せず、error の前の値を使う。
    let lastObservedSeconds: number | null = null
    let lastObservedPlaying: boolean | null = null
    if (video) {
      const observe = () => {
        if (!isCurrent() || video.readyState <= 0) return
        lastObservedSeconds = video.currentTime
        lastObservedPlaying = !video.paused
      }
      const observed = ['timeupdate', 'seeking', 'play', 'pause'] as const
      for (const type of observed) video.addEventListener(type, observe)
      teardown.push(() => {
        for (const type of observed) video.removeEventListener(type, observe)
      })
      video.addEventListener('loadedmetadata', markLoaded, { once: true })
      teardown.push(() => video.removeEventListener('loadedmetadata', markLoaded))
    }

    if (video && session.positionSession.startAt !== null) {
      const startAt = session.positionSession.startAt
      const apply = () => {
        if (isCurrent() && Math.abs(video.currentTime - startAt) > 0.5) video.currentTime = startAt
      }
      const settle = () => {
        if (!isCurrent()) return
        const settledAt = position.settleResumePosition(sessionKey, video)
        if (settledAt === null) return
        reportPositionSettled(settledAt)
      }
      video.addEventListener('loadedmetadata', apply, { once: true })
      video.addEventListener('canplay', settle, { once: true })
      teardown.push(() => {
        video.removeEventListener('loadedmetadata', apply)
        video.removeEventListener('canplay', settle)
      })
    }

    // 回復の依頼は同期に呼ぶ（呼び出しは error の listener の中で起きる）。結果だけを待つ。
    const handOff = async (media: HTMLVideoElement | null): Promise<boolean> => {
      if (!isCurrent()) return false
      return recovery.handoffRecordingError({
        key: sessionKey,
        recordingId,
        sourceURL: url,
        media,
        positionSeconds: position.readRecoveryPosition(
          sessionKey,
          lastObservedSeconds ?? media?.currentTime ?? null,
        ),
        wasPlaying: lastObservedPlaying ?? undefined,
        allowSameSourceRetry: true,
      })
    }

    const abort = new AbortController()
    teardown.push(() => abort.abort())
    let stopLiveWatch = () => {}
    teardown.push(() => stopLiveWatch())
    // ライブの失敗・停滞・終了は、表示を確定してから player を止める。
    const showLiveError = (liveError: LiveLoadError) => {
      if (!isCurrent()) return
      position.markReportingBlocked(sessionKey, video)
      stopLiveWatch()
      destroyPlayer()
      setMediaPlaying(false)
      setError(liveError)
      setLoading(false)
    }

    // ライブの停滞・終了は一度だけ扱う。取り直しの結果を待つ間に来ても、表示を先に奪わない（結果を待つ）。
    const endLive = () => {
      if (failed) return
      failed = true
      showLiveError(liveNeutralError)
    }

    // 失敗は一度だけ扱う（error イベントと load の reject が両方来うる）。
    const fail = () => {
      if (failed || !isCurrent()) return
      failed = true
      if (live) {
        // 取り直しの結果が来る前に止まった（cleanup）ときは、isCurrent が false で何もしない。
        retryLiveFailure(url, abort.signal).then(showLiveError, () => showLiveError(liveNeutralError))
        return
      }
      const finish = (handled: boolean) => {
        position.markReportingBlocked(sessionKey, video)
        destroyPlayer()
        if (handled) return
        setMediaPlaying(false)
        setError(liveNeutralError)
        setLoading(false)
      }
      void handOff(video).then(finish, () => finish(false))
    }

    // ライブの 1 秒の刻み。入力が終わって先読みを再生し終えたとき、または映像が止まったときは中立のエラーにする。
    // どちらでもなければ先読みを計器へ渡す。
    if (live && video) {
      const stall = createStallTracker()
      const timer = window.setInterval(() => {
        if (!isCurrent()) return
        const bufferSec = liveBufferAheadSeconds(video.buffered, video.currentTime)
        // 0.5 秒未満は再生し終えたと見なす（先読みは刻みの間に減るので、ぴったり 0 は待たない）。
        if (inputEnded && (bufferSec === null || bufferSec < 0.5)) {
          endLive()
          return
        }
        const stalled = observeStall(
          stall,
          {
            paused: video.paused,
            hidden: document.visibilityState === 'hidden',
            currentTime: video.currentTime,
          },
          Date.now(),
        )
        if (stalled) {
          endLive()
          return
        }
        reportDiagnostics({ bufferSec })
      }, 1000)
      stopLiveWatch = () => {
        window.clearInterval(timer)
        reportDiagnostics(null)
      }
    }

    async function start() {
      if (!video || !isCurrent()) return

      if (session.resumePlayback) {
        const resume = () => {
          if (!isCurrent() || !recovery.consumeResumeOnCanPlay(sessionKey)) return
          void video.play().catch(() => {
            if (isCurrent()) setMediaPlaying(false)
          })
        }
        video.addEventListener('canplay', resume, { once: true })
        teardown.push(() => video.removeEventListener('canplay', resume))
      }

      const created = await (createPlayer ?? createDefaultPlayer)(video, {
        openGopRecovery: 'recovery-point',
        follow: followRef.current,
        zeroAtFirstVideo: true,
        // 放送の TS はインターレースのまま H.264 になるので、表示の前に解除する。
        deinterlace: true,
        deinterlacer: createDeinterlacer,
      })
      if (!isCurrent()) {
        created.destroy()
        return
      }
      player = created
      currentPlayerRef.current = created

      created.addEventListener('audio', () => {
        if (isCurrent()) applyTsAudio(created, audioRef.current)
      })
      created.addEventListener('seekable', () => {
        if (!isCurrent()) return
        seekableRef.current = true
        if (!followRef.current) finalizeSession(sessionKey)
      })
      created.addEventListener('error', () => fail())
      created.addEventListener('statechange', (event) => {
        // ライブは中継の応答が終わると入力が終わる。先読みを再生し終えた刻みで停止として見せる。
        if (live && event.detail.state === 'completed') inputEnded = true
      })

      try {
        await created.load(url)
      } catch (err) {
        // 中断（cleanup・destroy）で届いた reject は失敗ではない。
        if (!isCurrent() || (err instanceof DOMException && err.name === 'AbortError')) return
        fail()
        return
      }
      if (!isCurrent()) return
      applyTsAudio(created, audioRef.current)
      setLoading(false)
    }

    void start().catch(() => fail())

    return () => {
      cancelled = true
      endSession(session, video)
      for (const fn of teardown) fn()
      destroyPlayer()
      if (video) {
        video.removeAttribute('src')
        video.load()
      }
    }
  }, [createPlayer, live, recordingId, renderedSessionKey, url, videoRef, position, recovery])

  return { error, loading }
}
