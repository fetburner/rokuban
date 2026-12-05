import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { AudioTracks, Mpeg2TsPlayer, Mpeg2TsPlayerOptions } from '@mpeg2toh264/player'
import {
  createCaptionLayers,
  type CaptionLayers,
  type CaptionLayersFactory,
  type CaptionVisibility,
} from '@/lib/captions'
import { createDeinterlacer } from '@/lib/deinterlace'
import {
  classifyLiveFailure,
  liveBufferSeconds,
  observeStall,
  type LiveAudioChoice,
  type LiveDiagnostics,
  type LiveLoadError,
  type StallTracker,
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
 * useTsSession は録画の原本 TS を再生する player の生存期間（生成・load・音声・follow・破棄）を所有する。
 *
 * `url` が空のときは何もしない。LivePlayer は録画と live の hook を両方呼ぶので（hook は条件付きで
 * 呼べない）、使わない側には空の URL を渡す。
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
  videoRef: RefObject<HTMLVideoElement | null>
  position: PlaybackPositionController
  recovery: PlaybackRecoveryController
  audio: LiveAudioChoice | undefined
  /** 字幕の層の表示。切り替えても player は作り直さず、層の表示だけを替える。 */
  captions: boolean
  /** 文字スーパーの層の表示。字幕とは独立に切り替える。 */
  superimpose: boolean
  /** 入力がまだ伸びる間 true（録画中、または取り込みの pending / transferring）。 */
  follow: boolean
  /**
   * ライブ（中継）のときだけ渡す。失敗は録画の回復に渡さず、中継を 1 回取り直して分類した
   * エラーを表示する（`classifyLiveFailure`）。1 秒ごとに停滞と計器を観測する。
   */
  live?: { onDiagnostics: (diagnostics: LiveDiagnostics | null) => void }
  createPlayer?: TsPlayerFactory
  /** 字幕と文字スーパーの層を作る。省略時は aribb24.js を使う（テストは偽物で差し替える）。 */
  createCaptions?: CaptionLayersFactory
  onSessionStart: (sessionKey: string) => TsSessionRuntime
  onSessionEnd: (session: TsSessionRuntime, video: HTMLVideoElement | null) => void
  onPositionSettled: (seconds: number) => void
  setMediaPlaying: (playing: boolean) => void
}) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<LiveLoadError | null>(null)
  const currentPlayerRef = useRef<TsPlayerLike | null>(null)
  const audioRef = useRef(options.audio)
  // 字幕の表示は ref に持つ。player を作るときに読み、切替は効果で層へ写す（player を作り直さない）。
  const captionVisibilityRef = useRef<CaptionVisibility>({ captions: options.captions, superimpose: options.superimpose })
  const captionLayersRef = useRef<CaptionLayers | null>(null)
  const followRef = useRef(options.follow)
  const seekableRef = useRef(false)
  const renderedSessionKeyRef = useRef(options.sessionKey)
  const {
    audio,
    createPlayer,
    follow,
    position,
    recordingId,
    recovery,
    sessionKey: renderedSessionKey,
    url,
    videoRef,
    captions,
    superimpose,
    createCaptions,
  } = options

  useLayoutEffect(() => {
    renderedSessionKeyRef.current = renderedSessionKey
  }, [renderedSessionKey])

  const beginSession = useEffectEvent((sessionKey: string) => options.onSessionStart(sessionKey))
  const endSession = useEffectEvent((session: TsSessionRuntime, video: HTMLVideoElement | null) => {
    options.onSessionEnd(session, video)
  })
  const setMediaPlaying = useEffectEvent((playing: boolean) => options.setMediaPlaying(playing))
  const reportDiagnostics = useEffectEvent((diagnostics: LiveDiagnostics | null) => {
    options.live?.onDiagnostics(diagnostics)
  })
  const liveMode = options.live !== undefined
  const reportPositionSettled = useEffectEvent((seconds: number) => options.onPositionSettled(seconds))
  const finalizeSession = useEffectEvent((sessionKey: string) => position.markFinalized(sessionKey))

  useEffect(() => {
    audioRef.current = audio
    const player = currentPlayerRef.current
    if (player) applyTsAudio(player, audio)
  }, [audio])

  useEffect(() => {
    const visibility = { captions, superimpose }
    captionVisibilityRef.current = visibility
    captionLayersRef.current?.setVisibility(visibility)
  }, [captions, superimpose])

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
    // 録画の hook と live の hook の片方は URL が空で呼ばれる。その側では何もしない。
    if (url === '') return undefined
    let cancelled = false
    // 切替の render 後から passive cleanup までの間も旧 listener を止める。
    const sessionKey = renderedSessionKey
    const video = videoRef.current
    const session = beginSession(sessionKey)
    let player: TsPlayerLike | null = null
    let playerDestroyed = false
    let failed = false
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

    let captionLayers: CaptionLayers | null = null
    const destroyPlayer = () => {
      if (!player || playerDestroyed) return
      playerDestroyed = true
      if (currentPlayerRef.current === player) currentPlayerRef.current = null
      if (captionLayers) {
        captionLayers.destroy()
        if (captionLayersRef.current === captionLayers) captionLayersRef.current = null
        captionLayers = null
      }
      player.destroy()
    }

    // live の停滞と計器。1 秒ごとに観測し、失敗の後と cleanup で止める（null は 1 回だけ届ける）。
    // 取り直しの中断は cleanup の abort で行う（destroyPlayer の後も `isCurrent` は使わない）。
    const liveAbort = new AbortController()
    const stall: StallTracker = { watch: null }
    let liveTimer: ReturnType<typeof setInterval> | null = null
    let liveStopped = false
    const stopLive = () => {
      if (liveTimer !== null) {
        clearInterval(liveTimer)
        liveTimer = null
      }
      if (!liveMode || liveStopped) return
      liveStopped = true
      reportDiagnostics(null)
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

    // ライブの失敗は録画の回復に渡さない。player を破棄してから中継を 1 回取り直し、分類したエラーを出す。
    // 取り直しが中断されたとき（cleanup）は結果を捨てる。
    const failLive = () => {
      stopLive()
      destroyPlayer()
      setMediaPlaying(false)
      void classifyLiveFailure(url, liveAbort.signal).then((classified) => {
        if (classified === null || liveAbort.signal.aborted) return
        setError(classified)
        setLoading(false)
      })
    }

    // 失敗は一度だけ扱う（error イベントと load の reject、ライブの completed が来うる）。
    const fail = () => {
      if (failed || !isCurrent()) return
      failed = true
      if (liveMode) {
        failLive()
        return
      }
      const finish = (handled: boolean) => {
        position.markReportingBlocked(sessionKey, video)
        destroyPlayer()
        if (handled) return
        setMediaPlaying(false)
        setError({ kind: 'other', status: 0, message: '' })
        setLoading(false)
      }
      void handOff(video).then(finish, () => finish(false))
    }

    // 1 秒ごとの観測（ライブだけ）。停滞はエラー表示に落とし、計器の値を届ける。
    const tickLive = () => {
      if (!video || !isCurrent()) return
      const stalled = observeStall(
        stall,
        // 再生の復帰を待つ間（canplay 前）は video が paused のままなので、数えない側から外す。
        { paused: video.paused && !recovery.isResumePending(sessionKey), hidden: document.hidden, currentTime: video.currentTime },
        Date.now(),
      )
      if (stalled) {
        fail()
        return
      }
      reportDiagnostics({ bufferSec: liveBufferSeconds(video.buffered, video.currentTime) })
    }
    if (liveMode && video) liveTimer = setInterval(tickLive, 1000)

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

      // 字幕と文字スーパーの PES は、どちらも両方の層に渡す。どちらの層に描くかは aribb24.js が決める。
      const layers = (createCaptions ?? createCaptionLayers)(video, captionVisibilityRef.current)
      captionLayers = layers
      captionLayersRef.current = layers
      created.addEventListener('private_stream_1', (event) => {
        if (isCurrent()) layers.push(event.detail)
      })
      created.addEventListener('private_stream_2', (event) => {
        if (isCurrent()) layers.push(event.detail)
      })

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
        // 入力（ライブは中継の応答）が終わると completed になる。ライブは follow: false なので、
        // これは「入力が尽きた」ことであり、ライブでは失敗として扱う（契約: player.d.ts の protocol）。
        if (liveMode && event.detail.state === 'completed') fail()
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
      liveAbort.abort()
      stopLive()
      endSession(session, video)
      for (const fn of teardown) fn()
      destroyPlayer()
      if (video) {
        video.removeAttribute('src')
        video.load()
      }
    }
  }, [createCaptions, createPlayer, liveMode, recordingId, renderedSessionKey, url, videoRef, position, recovery])

  return { error, loading }
}
