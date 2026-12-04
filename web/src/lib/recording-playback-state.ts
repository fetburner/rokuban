import {
  isRecordingTsGenerationGap,
  selectRecordingPlaybackSource,
  type RecordingPlaybackSource,
  type RecordingPlaybackSourceInput,
} from '@/lib/recording-playback-source'
import { PLAYBACK_POSITION_MINIMUM_MS } from '@/lib/playback-position'

/** PlaybackStartTarget は録画再生を始めるときの位置の意図を表す。 */
export type PlaybackStartTarget =
  | { kind: 'resume' }
  | { kind: 'beginning' }
  | { kind: 'offset'; seconds: number }

type PlaybackStateBase = {
  target: PlaybackStartTarget
  generation: number
}

/** PlaybackFixedTarget は録画 HLS の player の開始位置。読み込み時に固定するので resume を持たない。 */
export type PlaybackFixedTarget = Exclude<PlaybackStartTarget, { kind: 'resume' }>

type RecordingTsPlayerState = Extract<PlaybackState, { kind: 'player'; source: 'recording-ts' }>

/** PlaybackState は詳細画面が所有する再生元選択とプレイヤー接続状態を表す。 */
export type PlaybackState =
  | (PlaybackStateBase & {
      /** 再生元を待っている間の autoPlay は、利用可能になったら再生する要求。 */
      kind: 'unavailable'
      source: 'none'
      autoPlay: boolean
    })
  | (PlaybackStateBase & {
      /** HLS の開始ポスターを表示し、利用者の開始操作を待つ。 */
      kind: 'poster'
      source: 'recording-ts'
    })
  | (PlaybackStateBase & {
      /** HLS player の開始位置は固定し、進捗の更新で変えない。 */
      kind: 'player'
      source: 'recording-ts'
      target: PlaybackFixedTarget
      /** autoPlay は読み込み時に渡す意図で、video の実際の再生状態ではない。 */
      autoPlay: boolean
    })
  | (PlaybackStateBase & {
      kind: 'player'
      source: 'encoded'
      autoPlay: boolean
    })

export type PlaybackRetryState = {
  count: number
  position: number
}

export type PlaybackSourceErrorResult = {
  state: PlaybackState
  retry?: PlaybackRetryState
}

export type InitialPlaybackOptions = {
  autoPlay: boolean
  startAtBeginning: boolean
  resumePositionMs?: number
}

function savedResumeTarget(
  resumePositionMs: number | undefined,
): Extract<PlaybackStartTarget, { kind: 'offset' }> {
  return {
    kind: 'offset',
    seconds: resumePositionMs !== undefined && resumePositionMs >= PLAYBACK_POSITION_MINIMUM_MS
      ? resumePositionMs / 1000
      : 0,
  }
}

function fixedStartTarget(target: PlaybackStartTarget): PlaybackFixedTarget {
  return target.kind === 'resume' ? { kind: 'offset', seconds: 0 } : target
}

function recordingTsPlayerState(
  target: PlaybackStartTarget,
  autoPlay: boolean,
  generation: number,
): RecordingTsPlayerState {
  return { kind: 'player', source: 'recording-ts', target: fixedStartTarget(target), autoPlay, generation }
}

function playerState(
  source: Exclude<RecordingPlaybackSource, 'none'>,
  target: PlaybackStartTarget,
  autoPlay: boolean,
  generation: number,
): Extract<PlaybackState, { kind: 'player' }> {
  if (source === 'recording-ts') return recordingTsPlayerState(target, autoPlay, generation)
  return { kind: 'player', source, target, autoPlay, generation }
}

function stateForSource(
  source: RecordingPlaybackSource,
  target: PlaybackStartTarget,
  autoPlay: boolean,
  generation: number,
): PlaybackState {
  if (source === 'none') return { kind: 'unavailable', source, target, autoPlay, generation }
  if (source === 'recording-ts' && !autoPlay) return { kind: 'poster', source, target, generation }
  return playerState(source, target, autoPlay, generation)
}

/** createPlaybackState は録画の再生元と開始要求から初期状態を作る。 */
export function createPlaybackState(
  selection: RecordingPlaybackSourceInput,
  options: InitialPlaybackOptions,
): PlaybackState {
  const source = selectRecordingPlaybackSource(selection)
  let target: PlaybackStartTarget = options.startAtBeginning ? { kind: 'beginning' } : { kind: 'resume' }
  if (source === 'recording-ts' && options.autoPlay && !options.startAtBeginning) {
    target = savedResumeTarget(options.resumePositionMs)
  }
  return stateForSource(source, target, options.autoPlay, 0)
}

function selectedErrorSource(
  current: Extract<PlaybackState, { kind: 'player' }>,
  selection: RecordingPlaybackSourceInput,
): RecordingPlaybackSource {
  const keepCurrentTsDuringGenerationGap = current.source === 'recording-ts' &&
    isRecordingTsGenerationGap(selection)
  return selectRecordingPlaybackSource({
    ...selection,
    hasPlaybackUrl: selection.hasPlaybackUrl || keepCurrentTsDuringGenerationGap,
  })
}

/** reconcilePlaybackState は未開始の選択に API 更新を反映し、消えた encoded 版を退く。 */
export function reconcilePlaybackState(
  current: PlaybackState,
  selection: RecordingPlaybackSourceInput,
  options: Pick<InitialPlaybackOptions, 'startAtBeginning' | 'resumePositionMs'>,
): PlaybackState {
  const source = selectRecordingPlaybackSource(selection)

  switch (current.kind) {
    case 'player':
      // 残る版があるならプレイヤーが既定の版へ張り直すので、最後の版が消えたときだけ再生元を替える。
      if (current.source === 'encoded' && !selection.hasEncoded) {
        return stateForSource(source, current.target, false, current.generation + 1)
      }
      return current
    case 'poster':
    case 'unavailable': {
      if (source === current.source) return current
      const autoPlay = current.kind === 'unavailable' && current.autoPlay
      const next = createPlaybackState(selection, {
        autoPlay,
        startAtBeginning: options.startAtBeginning,
        resumePositionMs: options.resumePositionMs,
      })
      return { ...next, generation: current.generation + 1 }
    }
    default: {
      // 状態の種類を足したら、ここで型エラーになって分岐の追加を促す。
      const exhaustive: never = current
      return exhaustive
    }
  }
}

/** startPlayback は HLS ポスターから、保存位置または既存の目標位置で再生を始める。 */
export function startPlayback(
  current: Extract<PlaybackState, { kind: 'poster' }>,
  resumePositionMs: number | undefined,
): RecordingTsPlayerState {
  const target = current.target.kind === 'beginning' || current.target.kind === 'offset'
    ? current.target
    : savedResumeTarget(resumePositionMs)
  return recordingTsPlayerState(target, true, current.generation)
}

/** startPlaybackFromBeginning は HLS ポスターから先頭を再生する。 */
export function startPlaybackFromBeginning(
  current: Extract<PlaybackState, { kind: 'poster' }>,
): RecordingTsPlayerState {
  return recordingTsPlayerState({ kind: 'beginning' }, true, current.generation + 1)
}

function targetAtCurrentPosition(
  current: PlaybackState,
  source: Exclude<RecordingPlaybackSource, 'none'>,
  positionSeconds: number | undefined,
  resumePositionMs: number | undefined,
): PlaybackStartTarget {
  const position = positionSeconds ?? (current.target.kind === 'offset' ? current.target.seconds : undefined) ?? (
    source === 'recording-ts' && current.target.kind !== 'beginning'
      ? savedResumeTarget(resumePositionMs).seconds
      : undefined
  )
  return position === undefined ? current.target : { kind: 'offset', seconds: position }
}

/** selectPlaybackSource は版タブでの明示選択と現在位置を次の再生元へ渡す。 */
export function selectPlaybackSource(
  current: PlaybackState,
  source: Exclude<RecordingPlaybackSource, 'none'>,
  positionSeconds: number | undefined,
  resumePositionMs: number | undefined,
): Extract<PlaybackState, { kind: 'player' }> {
  return playerState(
    source,
    targetAtCurrentPosition(current, source, positionSeconds, resumePositionMs),
    true,
    current.generation + 1,
  )
}

/** playbackResumePositionMs は開始目標を API の再生位置入力へ変換する。 */
export function playbackResumePositionMs(
  target: PlaybackStartTarget,
  savedPositionMs: number | undefined,
): number | undefined {
  if (target.kind === 'beginning') return undefined
  if (target.kind === 'offset') return Math.max(0, Math.round(target.seconds * 1000))
  return savedPositionMs
}

/** recordingStartPositionSeconds は録画 HLS player の開始目標を録画 HLS の時間軸へ変換する。 */
export function recordingStartPositionSeconds(target: PlaybackFixedTarget): number {
  return target.kind === 'beginning' ? 0 : target.seconds
}

/** transitionPlaybackSourceError は最新の選択を使ってエラー後の再生元を遷移させる。 */
export function transitionPlaybackSourceError(
  current: Extract<PlaybackState, { kind: 'player' }>,
  input: {
    selection: RecordingPlaybackSourceInput
    positionSeconds: number | undefined
    wasPlaying: boolean
    allowSameSourceRetry: boolean
    retry: PlaybackRetryState
    resumePositionMs?: number
  },
): PlaybackSourceErrorResult {
  const source = selectedErrorSource(current, input.selection)
  const position = input.positionSeconds
  if (source === 'none') return { state: current }

  if (source !== current.source) {
    return {
      state: playerState(
        source,
        targetAtCurrentPosition(current, source, position, input.resumePositionMs),
        input.wasPlaying,
        current.generation + 1,
      ),
    }
  }

  if (!input.allowSameSourceRetry || current.source !== 'recording-ts' || input.retry.count >= 2) {
    return { state: current }
  }

  return {
    state: {
      ...current,
      target: fixedStartTarget(targetAtCurrentPosition(current, source, position, input.resumePositionMs)),
      autoPlay: input.wasPlaying,
      generation: current.generation + 1,
    },
    retry: { count: input.retry.count + 1, position: position ?? 0 },
  }
}
