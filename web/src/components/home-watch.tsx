import { Fragment, useEffect, useLayoutEffect, useRef, useState, type Ref, type RefObject } from 'react'
import { Link } from '@tanstack/react-router'

import type { CircuitBreaker, Recording } from '@/api/generated'
import { PageContent, ListSkeleton } from '@/components/page'
import { ThumbnailOverlay } from '@/components/thumbnail-overlay'
import { describeBreakerName, describeBreakerReason } from '@/lib/breaker'
import { formatDate, formatDuration, formatPlaybackTime, formatTime } from '@/lib/format'
import { saveHomeModePreference } from '@/lib/home-mode'
import {
  continueRowsToShow,
  HOME_CONTINUE_STACKED_ROWS,
  type HomeHeroChoice,
} from '@/lib/home-selection'
import { playbackResumeSeconds } from '@/lib/playback-position'
import { programTitle } from '@/lib/program-labels'
import { HERO_THUMBNAIL_SIZES, heroThumbnailSrcSet } from '@/lib/thumbnail-srcset'
import { cn } from '@/lib/utils'

const HOME_ARRIVAL_CARD_MIN_WIDTH_PX = 176
const HOME_ARRIVAL_CARD_GAP_PX = 12
// 1 行の高さが測れないときの見積もり（題名の行とパディングの合計）。
const HOME_CONTINUE_ROW_FALLBACK_PX = 41
// 録画中の行が主役の決定を待つ上限。計るのは HomeWatchView が出た時点（ホームの chunk の読み込み直後）から。
// Mobile 相当の計測で、主役はこの時点から約 0.4 秒で決まった。
// 根拠は docs/frontend/home.md「ほかの新着と録画中の行」。
// e2e/home-recording-strip.mjs の HERO_WAIT_MS は同じ値を手で写してある。
export const HOME_RECORDING_STRIP_HERO_WAIT_MS = 2_000

/**
 * HomeWatchData は「見る」の本文が描く材料で、useHomeData が作る。
 * heroChoice は未解決なら undefined、候補が無い・取得失敗なら null で、
 * 失敗は heroError で区別する。
 */
export type HomeWatchData = {
  heroChoice: HomeHeroChoice | null | undefined
  heroError: boolean
  arrivals: Recording[]
  continueRest: Recording[]
  recordingsInProgress: Recording[]
  recordingsPending: boolean
  recordingsError: boolean
}

/**
 * HomeWatchView は「見る」の本文を描く。
 * 次に見る 1 本・ほかの新着・録画中の行を並べ、材料は data から受け取る。
 */
export function HomeWatchView({
  data,
}: {
  data: HomeWatchData
}) {
  const {
    heroChoice,
    heroError,
    arrivals,
    continueRest,
    recordingsInProgress,
    recordingsPending,
    recordingsError,
  } = data
  const heroPending = heroChoice === undefined
  const [heroWaitExpired, setHeroWaitExpired] = useState(false)
  useEffect(() => {
    if (!heroPending) return
    const timer = window.setTimeout(() => setHeroWaitExpired(true), HOME_RECORDING_STRIP_HERO_WAIT_MS)
    return () => window.clearTimeout(timer)
  }, [heroPending])
  // 録画中の行は主役と新着の下にある。主役より先に出すと、主役と新着が出たときに押し下げられる。
  // 主役が遅い・失敗するときは待ち続けず、上限で出す。
  const recordingStripReady = !heroPending || heroWaitExpired

  return (
    <PageContent>
      <div className="flex flex-col gap-5 px-4 py-4">
        {heroChoice === undefined ? (
          <div aria-label="次に見る録画を読み込み中" role="status">
            <ListSkeleton rows={3} />
          </div>
        ) : heroError ? (
          <p role="alert" className="text-sm text-destructive">
            次に見る録画の取得に失敗しました
          </p>
        ) : heroChoice !== null ? (
          <WatchHero choice={heroChoice} continueRest={continueRest} />
        ) : null}

        {heroChoice !== undefined && arrivals.length > 0 && (
          <HomeNewArrivals recordings={arrivals} />
        )}

        {recordingStripReady && !recordingsPending && recordingsInProgress.length > 0 && (
          <RecordingStrip recordings={recordingsInProgress} />
        )}
        {recordingsError && (
          <p role="alert" className="text-sm text-destructive">
            録画中の取得に失敗しました
          </p>
        )}
      </div>
    </PageContent>
  )
}

/** 「次に見る 1 本」。幅が広い画面ではサムネイルの高さを抑え、下の棚も初期画面に入れる。 */
function WatchHero({ choice, continueRest }: { choice: HomeHeroChoice; continueRest: Recording[] }) {
  const { recording, kind } = choice
  const thumbnailRef = useRef<HTMLAnchorElement>(null)
  const detail: RecordingDetailLink = {
    to: '/recordings/$id',
    params: { id: String(recording.id) },
  }
  const resumePosition = recording.resumePositionMs
  const playbackPositionLabel = resumePosition === undefined
    ? undefined
    : `${formatPlaybackTime(Math.max(0, resumePosition / 1000))} / ${formatPlaybackTime(
        Math.max(0, recording.durationMs / 1000),
      )}`
  const progress =
    resumePosition !== undefined && recording.durationMs > 0
      ? Math.max(0, Math.min(100, (resumePosition / recording.durationMs) * 100))
      : undefined
  // カットなしを優先する。原本 ms の再開位置をそのまま渡せ、区間写像を要しないため。
  // カット版だけがある場合は、その asset に凍結された keepRanges で原本時間から写す。
  const resumeAsset = kind === 'continue'
    ? (recording.encodedAssets ?? []).find((asset) => asset.cut !== true) ?? recording.encodedAssets?.[0]
    : undefined
  const resumeSeconds = resumeAsset === undefined || resumePosition === undefined ||
      (resumeAsset.cut === true && (resumeAsset.keepRanges === undefined || resumeAsset.keepRanges.length === 0))
    ? null
    : playbackResumeSeconds(
        resumePosition,
        resumeAsset.cut === true ? resumeAsset.keepRanges : undefined,
      )
  const resumeSrc = resumeAsset === undefined
    ? undefined
    : recording.media.encoded.find((m) => m.profile === resumeAsset.profile)?.url
  const resumeVideo = resumeSrc !== undefined && resumeSeconds !== null
    ? { src: resumeSrc, targetSeconds: resumeSeconds }
    : undefined

  return (
    <section aria-label="次に見る 1 本" className="flex min-w-0 flex-col items-start gap-3 md:flex-row md:gap-5">
      <HomeThumbnail
        recording={recording}
        hero
        progress={progress}
        detail={detail}
        resumeVideo={resumeVideo}
        linkRef={thumbnailRef}
      />
      <div className="flex w-full min-w-0 flex-col gap-1 md:flex-1">
        <p className="text-xs text-muted-foreground">次に見る · {kind === 'continue' ? '続きから' : '新着'}</p>
        <h2 className="text-lg leading-snug font-semibold text-balance md:text-xl">
          {programTitle(recording.title)}
        </h2>
        <p className="text-xs text-muted-foreground">
          {formatDate(recording.startAt)} {formatTime(recording.startAt)} · {recording.serviceName}
          {playbackPositionLabel !== undefined && ` · ${playbackPositionLabel}`}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Link
            {...detail}
            data-testid="home-primary-action"
            className="inline-flex min-h-10 pointer-coarse:min-h-11 items-center justify-center rounded border border-primary bg-primary px-3 text-sm font-medium text-primary-foreground"
          >
            <span aria-hidden="true" className="mr-1">
              ▶
            </span>
            {kind === 'continue' ? '続きから再生' : '再生'}
          </Link>
          {kind === 'continue' && (
            <Link
              {...detail}
              search={{ fromBeginning: true }}
              className="inline-flex min-h-9 pointer-coarse:min-h-11 items-center justify-center rounded border border-border bg-card px-3 text-sm hover:bg-muted"
            >
              最初から
            </Link>
          )}
        </div>
        {continueRest.length > 0 && (
          <HomeContinueList recordings={continueRest} thumbnailRef={thumbnailRef} />
        )}
      </div>
    </section>
  )
}

/** 「ほかの続きから」。主役サムネイルの下端までに入る行だけを出し、残りは「あと N 本」で開く。 */
function HomeContinueList({ recordings, thumbnailRef }: { recordings: Recording[]; thumbnailRef: RefObject<HTMLAnchorElement | null> }) {
  const [rows, setRows] = useState(() => Math.min(recordings.length, HOME_CONTINUE_STACKED_ROWS))
  const listRef = useRef<HTMLUListElement>(null)

  // 注意: effect で DOM を測って state を書き換えるのは、ほかに手が無いときだけの例外である。真似しないこと。
  // 入る行数は、描いた後の配置（一覧の先頭からサムネイルの下端まで）を測らないと決まらず、描画関数の中でも CSS でも求められない。
  // useLayoutEffect で書き換えた行数は描く前に反映されるので、測る前の行数は画面に出ない。
  // props や state から求められる値の計算と、操作への応答には effect を使わない（react.dev の「You Might Not Need an Effect」）。
  useLayoutEffect(() => {
    const list = listRef.current
    const thumbnail = thumbnailRef.current
    if (!list || !thumbnail) return
    // 右の列は一覧の section の親。子の layout effect は親の ref より先に走るので、ref ではなく DOM をたどる。
    const column = list.parentElement?.parentElement
    if (!column) return
    const measure = () => {
      const listBox = list.getBoundingClientRect()
      const thumbnailBox = thumbnail.getBoundingClientRect()
      // 一覧がサムネイルの右にあるときだけ横並びとして扱う。phone の縦積みと、寸法の無い描画前・jsdom は縦積みにする。
      // 右の列がサムネイルより高い幅では空きが 0 になるが、縦積みとは扱わず 1 行だけ出す。
      const sideBySide = thumbnailBox.width > 0 && listBox.left >= thumbnailBox.right
      const available = sideBySide ? Math.max(0, thumbnailBox.bottom - listBox.top) : null
      const rowPx = list.firstElementChild?.getBoundingClientRect().height || HOME_CONTINUE_ROW_FALLBACK_PX
      const next = continueRowsToShow(recordings.length, available, rowPx)
      setRows((current) => (current === next ? current : next))
    }
    // 題名の折り返しで一覧の位置だけが動くことがあるので、一覧ではなく右の列の大きさを見る。
    const observer = new ResizeObserver(measure)
    observer.observe(thumbnail)
    observer.observe(column)
    measure()
    return () => observer.disconnect()
  }, [recordings.length, thumbnailRef])

  const shown = recordings.slice(0, rows)
  const hidden = recordings.slice(rows)
  return (
    <section aria-labelledby="home-continue-rest" data-testid="home-continue-list" className="mt-4 flex w-full flex-col">
      <h3 id="home-continue-rest" className="mb-1 text-xs font-semibold text-muted-foreground">ほかの続きから</h3>
      <ul ref={listRef}>{shown.map((recording) => <ContinueRow key={recording.id} recording={recording} />)}</ul>
      {hidden.length > 0 && (
        <details className="border-t border-border">
          <summary className="cursor-pointer py-3 pointer-coarse:py-3.5 text-xs text-muted-foreground">あと {hidden.length} 本</summary>
          <ul>{hidden.map((recording) => <ContinueRow key={recording.id} recording={recording} />)}</ul>
        </details>
      )}
    </section>
  )
}

/** 続きからの 1 行。残り時間は原本の時間で出し、主役のメタ行の「経過時間 / 再生時間」と時間軸をそろえる。 */
function ContinueRow({ recording }: { recording: Recording }) {
  const resumePosition = recording.resumePositionMs
  return (
    <li className="border-t border-border">
      <Link
        to="/recordings/$id"
        params={{ id: String(recording.id) }}
        // 44px ちょうどだと、実ブラウザの 44×44 判定（e2e/design-interactions.mjs）の下端の点が丸めで次の行の線に当たる。
        // 1px 足して通す。home-ops の min-h-12 より低く抑え、phone で新着 1 枚目を押し下げる量を減らす。
        className="flex min-h-10 pointer-coarse:min-h-[45px] items-center gap-3 text-sm underline-offset-2 hover:underline"
      >
        <span className="min-w-0 flex-1 truncate">{programTitle(recording.title)}</span>
        {resumePosition !== undefined && (
          <span className="shrink-0 text-xs text-muted-foreground">
            残り {formatDuration(Math.max(60_000, recording.durationMs - resumePosition))}
          </span>
        )}
      </Link>
    </li>
  )
}

/** 画面幅に入る列数を観測し、「ほかの新着」を 1 行分だけ表示する。 */
function HomeNewArrivals({ recordings }: { recordings: Recording[] }) {
  const [columns, setColumns] = useState(3)
  const listRef = useRef<HTMLUListElement>(null)

  // HomeContinueList と同じく、入る枚数は描いた後の幅を測らないと決まらない例外である。真似しないこと。
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return

    const measure = () => {
      const width = list.getBoundingClientRect().width
      const gap = Number.parseFloat(getComputedStyle(list).columnGap) || HOME_ARRIVAL_CARD_GAP_PX
      // phone は 3 枚。広い画面では 176px カードの列数に合わせる。
      const next = width < 640
        ? 3
        : Math.max(
            3,
            Math.floor((width + gap) / (HOME_ARRIVAL_CARD_MIN_WIDTH_PX + gap)),
          )
      setColumns((current) => (current === next ? current : next))
    }

    const observer = new ResizeObserver(measure)
    observer.observe(list)
    measure()
    return () => observer.disconnect()
  }, [])

  return (
    <section aria-labelledby="home-new-arrivals" className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="home-new-arrivals" className="text-sm font-semibold">
          ほかの新着
        </h2>
        <Link
          to="/series"
          className="inline-flex min-h-6 pointer-coarse:min-h-11 shrink-0 items-center text-xs text-muted-foreground underline-offset-2 hover:underline"
        >
          すべてのシリーズ →
        </Link>
      </div>
      <ul
        ref={listRef}
        data-testid="home-new-arrivals-grid"
        data-column-count={columns}
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
        className="grid gap-2 sm:gap-3"
      >
        {recordings.slice(0, columns).map((recording) => (
          <li key={recording.id} className="min-w-0">
            <Link
              to="/recordings/$id"
              params={{ id: String(recording.id) }}
              className="flex min-w-0 flex-col gap-1.5"
            >
              <HomeThumbnail recording={recording} />
              <span className="truncate text-xs text-muted-foreground">
                {programTitle(recording.title)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}

type RecordingDetailLink = {
  to: '/recordings/$id'
  params: { id: string }
}

function HomeThumbnail({
  recording,
  hero = false,
  progress,
  detail,
  resumeVideo,
  linkRef,
}: {
  recording: Recording
  hero?: boolean
  progress?: number
  detail?: RecordingDetailLink
  resumeVideo?: { src: string; targetSeconds: number }
  linkRef?: Ref<HTMLAnchorElement>
}) {
  const imageSrc = hero ? recording.media.thumbnailUrl : recording.media.thumbnailSmallUrl
  // 失敗は URL ごとに覚える。主役が別の録画に替わっても同じ要素が使い回されるので、真偽値で持つと
  // 前の録画の失敗が残り、新しい主画像を出さず、主画像を待たずに動画を取りに行く。
  const [failedImageSrc, setFailedImageSrc] = useState<string>()
  const failed = failedImageSrc === imageSrc
  // 主画像が srcset の小さい版を選んで読めなかったとき、その主画像（src の URL）だけ srcset を外して本体を
  // 読み直させる。小さい版は「配信の対象なのにファイルが無い」と 404 になり、本体へは落ちないため。
  // これも URL ごとに覚え、主役が替わったら新しい主画像では再び srcset を使う。
  const [fullOnlyImageSrc, setFullOnlyImageSrc] = useState<string>()
  const fullOnly = fullOnlyImageSrc === imageSrc
  const [resumeState, setResumeState] = useState<{
    key: string
    state: 'ready' | 'failed'
  }>()
  const resumeKey = resumeVideo === undefined
    ? undefined
    : `${recording.id}:${resumeVideo.src}:${resumeVideo.targetSeconds}`
  const currentResumeState = resumeKey === undefined || resumeState?.key !== resumeKey
    ? 'waiting'
    : resumeState.state
  // 再開フレームの動画は、主画像の読み込みが終わってから取りに行く（失敗でもよい）。
  // 細い回線で同時に取ると帯域を分け合い、主画像（LCP）が遅れるため。
  const heroImageSrc = hero ? recording.media.thumbnailUrl : undefined
  const [settledImageSrc, setSettledImageSrc] = useState<string>()
  const heroImageSettled = failed || heroImageSrc === undefined || settledImageSrc === heroImageSrc
  const resumeVideoSrc = heroImageSettled ? resumeVideo?.src : undefined
  const resumeTargetSeconds = resumeVideo?.targetSeconds
  const videoRef = useRef<HTMLVideoElement>(null)

  // 8 秒の打ち切りは、動画の取得を始めた時（この effect の開始）から数える。
  // 主画像を待つ間は数えない。数えると、細い回線ほど動画に残る時間が削られるため。
  useEffect(() => {
    const video = videoRef.current
    if (resumeVideoSrc === undefined || resumeTargetSeconds === undefined || !video) return

    let cancelled = false
    let callbackId: number | undefined
    let timeout: number | undefined
    const stateKey = `${recording.id}:${resumeVideoSrc}:${resumeTargetSeconds}`
    const detach = () => {
      cancelled = true
      window.clearTimeout(timeout)
      video.removeEventListener('loadedmetadata', seekToResumePosition)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      if (callbackId !== undefined) video.cancelVideoFrameCallback?.(callbackId)
    }
    // 打ち切ったら取得も止め、固定画像のまま確定する（failed から ready へ戻さない）。
    // src 属性を外すだけでは進行中の読み込みは止まらないので、外した後に load() で空の資源へ切り替える。
    // 遅い回線では後からコマに替わらなくなるが、固定画像へ戻した後の受信（数 MB）と途中の差し替えを避ける。
    const fail = () => {
      if (cancelled) return
      detach()
      video.removeAttribute('src')
      video.load()
      setResumeState({ key: stateKey, state: 'failed' })
    }
    const succeed = () => {
      if (cancelled) return
      window.clearTimeout(timeout)
      setResumeState({ key: stateKey, state: 'ready' })
    }
    // 29.97fps 固定でよい理由: ISDB の放送映像は 29.97 で、encode の deinterlace は yadif 既定モード
    // （フレームレートを変えない。internal/ffargs/ffargs.go）、extra_args の許可リスト
    // （extraArgTakesValue）に -r が無い。前提が崩れると毎回 8 秒後に固定画像へ戻り、黙って機能が消える。
    const frameToleranceSeconds = 1 / (30_000 / 1_001) + 0.001
    const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
      if (cancelled) return
      if (
        video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        Math.abs(metadata.mediaTime - resumeTargetSeconds) <= frameToleranceSeconds
      ) {
        succeed()
        return
      }
      callbackId = video.requestVideoFrameCallback(onFrame)
    }
    const onSeeked = () => {
      // seeked と HAVE_CURRENT_DATA がそろい、currentTime が要求位置にあれば、対象フレームは取得済み。
      // 停止中は requestVideoFrameCallback だけを待つと、この状態を ready にできない場合がある。
      if (
        !video.seeking &&
        video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        Math.abs(video.currentTime - resumeTargetSeconds) <= frameToleranceSeconds
      ) {
        succeed()
      }
    }
    const seekToResumePosition = () => {
      if (
        video.error ||
        !Number.isFinite(video.duration) ||
        video.duration <= resumeTargetSeconds ||
        typeof video.requestVideoFrameCallback !== 'function'
      ) {
        fail()
        return
      }
      callbackId = video.requestVideoFrameCallback(onFrame)
      try {
        video.currentTime = resumeTargetSeconds
      } catch {
        fail()
      }
    }
    const onError = fail

    timeout = window.setTimeout(fail, 8_000)
    video.addEventListener('loadedmetadata', seekToResumePosition)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('error', onError)
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) seekToResumePosition()
    // 片付けは、新しい描画が DOM に入った後に走る。新しい src が入っていれば、入れた時点で前の取得は
    // 打ち切られているので src に触れない。src 属性が外れただけ（主役が替わり、新しい主画像を待つ間）では
    // 取得は止まらないので、load() で空の資源へ切り替える。
    return () => {
      detach()
      if (!video.hasAttribute('src')) video.load()
    }
  }, [recording.id, resumeTargetSeconds, resumeVideoSrc])

  // 読み込み・失敗した URL は、描画時点の props ではなく要素の src 属性から取る。
  // 前の主画像の load が新しい描画の後に届いても、新しい主画像を読み込み済みと扱わないため。
  const image = (
    <>
      {!failed ? (
        <img
          data-testid={hero ? 'home-hero-thumbnail-image' : undefined}
          src={imageSrc}
          // 主画像は狭い画面・密度の低い画面で小さい版を選ばせる。読み込みの完了と失敗は src 属性の URL で
          // 覚えるので、どちらの版を読んでも src 属性は本体のまま変えない。
          srcSet={hero && !fullOnly ? heroThumbnailSrcSet(recording.media) : undefined}
          sizes={hero ? HERO_THUMBNAIL_SIZES : undefined}
          alt=""
          loading={hero ? 'eager' : 'lazy'}
          fetchPriority={hero ? 'high' : undefined}
          className="size-full object-cover"
          onLoad={hero ? (event) => setSettledImageSrc(event.currentTarget.getAttribute('src') ?? undefined) : undefined}
          onError={(event) => {
            const image = event.currentTarget
            const src = image.getAttribute('src') ?? undefined
            // srcset で選ばれた URL が src（本体）と違うなら、失敗したのは小さい版。本体の失敗とは記録せず、
            // srcset を外して本体を読み直す。読み直すまで load も failed も立たないので、動画は待たされる。
            // img.src は絶対 URL に解決されるので、同じく絶対 URL の currentSrc と比べる。currentSrc が空の環境
            // （jsdom など、画像を選ばない）では小さい版かどうか判れないので、従来どおり失敗として扱う。
            if (hero && image.hasAttribute('srcset') && image.currentSrc !== '' && image.currentSrc !== image.src) {
              setFullOnlyImageSrc(src)
              return
            }
            setFailedImageSrc(src)
          }}
        />
      ) : (
        <div className="size-full bg-muted" aria-hidden />
      )}
      {hero && resumeVideo !== undefined && (
        <video
          ref={videoRef}
          data-testid="home-hero-resume-video"
          aria-hidden="true"
          tabIndex={-1}
          src={currentResumeState === 'failed' ? undefined : resumeVideoSrc}
          data-resume-state={currentResumeState}
          muted
          playsInline
          preload="metadata"
          controls={false}
          className="pointer-events-none absolute inset-0 size-full object-cover"
          style={{ opacity: currentResumeState === 'ready' ? 1 : 0 }}
        />
      )}
      {hero && <ThumbnailOverlay serviceName={recording.serviceName} progress={progress} />}
    </>
  )
  const className = cn(
    'relative aspect-video w-full min-w-0 overflow-hidden rounded border border-border bg-muted',
    // calc の 25rem は映像の外に積む縦の予算: ページ見出し・本文の上下余白・局名/番組名/時刻の 3 行。
    // e2e/design-screenshots.mjs は主役サムネイルと新着 1 枚目が初期画面に入るかを測る。
    hero &&
      'md:flex-[1.7_1_0%] md:max-w-[clamp(24rem,calc((100dvh-25rem)*16/9),64rem)]',
  )

  if (detail !== undefined) {
    return (
      <Link
        {...detail}
        ref={linkRef}
        data-testid="home-next-watch-thumbnail"
        tabIndex={-1}
        aria-hidden="true"
        className={className}
      >
        {image}
      </Link>
    )
  }

  return (
    <div className={className}>
      {image}
    </div>
  )
}

/** ブレーカーは見る側にも影響するため、警告一覧を複製せず帯で知らせる。 */
export function WatchBreakerBand({ breakers }: { breakers: readonly CircuitBreaker[] }) {
  return (
    <div
      role="alert"
      data-testid="home-watch-breaker-band"
      className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-destructive/30 bg-destructive/10 px-4 py-2 text-xs"
    >
      {breakers.map((breaker) => (
        <Fragment key={`${breaker.site}:${breaker.name}`}>
          <span className="font-semibold text-destructive max-md:basis-full">
            {describeBreakerName(breaker.name)}が停止中
          </span>
          {describeBreakerReason(breaker.name) && (
            <span className="min-w-0 flex-1 text-foreground">
              {describeBreakerReason(breaker.name)}
            </span>
          )}
        </Fragment>
      ))}
      <Link
        to="/"
        search={{ mode: 'ops' }}
        onClick={() => saveHomeModePreference('ops')}
        className="ml-auto shrink-0 text-foreground underline underline-offset-2"
      >
        管理で見る
      </Link>
    </div>
  )
}

/** 録画中の件数と録画詳細への導線を一行に畳む。 */
function RecordingStrip({ recordings }: { recordings: readonly Recording[] }) {
  const first = recordings[0]
  if (first === undefined) return null
  const titles = recordings.map((recording) => programTitle(recording.title)).join(' · ')
  return (
    <section
      aria-label="録画中"
      data-testid="home-recording-strip"
      className="flex min-w-0 items-center gap-2 border-t border-border pt-3 text-xs"
    >
      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-tally px-1.5 py-0.5 font-medium text-tally-foreground whitespace-nowrap">
        <span aria-hidden="true">●</span> 録画中 {recordings.length}
      </span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">{titles}</span>
      <Link
        to="/recordings/$id"
        params={{ id: String(first.id) }}
        className="inline-flex min-h-6 pointer-coarse:min-h-11 shrink-0 items-center text-primary underline-offset-2 hover:underline"
      >
        録画を見る →
      </Link>
    </section>
  )
}
