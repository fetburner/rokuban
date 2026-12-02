import { Link, useNavigate, useSearch as useRouteSearch } from '@tanstack/react-router'
import { useQueries, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Play } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  getListProgramsQueryKey,
  getListProgramsQueryOptions,
  getRecording,
  listPrograms,
  useGetRecording,
  useListLiveProfiles,
  useListPrograms,
  useListReservations,
  type ListProgramsParams,
  type ProgramListItem,
  type Recording,
} from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { EmptyState, ErrorState, ListSkeleton, PageHeader } from '@/components/page'
import { LiveInterruptionWarning } from '@/components/live-interruption-warning'
import { LivePlayer } from '@/components/live-player'
import { TunerStatus } from '@/components/tuner-status'
import { buttonVariants } from '@/components/ui/button'
import { useLiveCapability } from '@/lib/capabilities'
import { useNow } from '@/lib/use-now'
import {
  currentProgramWindow,
  formatLiveDiagnostics,
  isRecordedProgramOffset,
  liveProfileLabel,
  nextProgramRefreshMs,
  nextLowerProfile,
  pickInitialService,
  remainingProgramMinutes,
  scheduledProgramAt,
  validLiveAudio,
  validLiveProfile,
  type LiveDiagnostics,
  type StallHandling,
} from '@/lib/live'
import { recordingPlaybackDurationMs, recordingTimeline } from '@/lib/recording-timeline'
import { recordingDetailQueryKey } from '@/lib/recording-detail-cache'
import { isRecordingHlsGenerationGap } from '@/lib/recording-playback-source'
import { upcomingInterruptingReservation } from '@/lib/live-interruption'
import { channelTypeLabel, groupByChannelType, orderServices } from '@/lib/epg-grid'
import { formatTime, formatTimeRange, isAiring } from '@/lib/format'
import { siteServiceKey, useAllSitesServices, type SiteProgram, type SiteService } from '@/lib/all-sites-services'
import { cn } from '@/lib/utils'

/**
 * The display clock updates each second. Site-wide EPG queries refresh at known
 * programme boundaries; the selected-channel query also includes upcoming
 * programmes so the detail panel can show what is next.
 */
const scheduleClockTickMs = 1_000
const programWindowMs = 60_000
const tanstackDefaultQueryGcTimeMs = 5 * 60_000
const maxQueryGcTimeMs = 2_147_483_647
const selectedProgramWindowMs = 6 * 60 * 60_000

/**
 * cachedProgramWindowAnchor は利用中の予定窓を query cache から導出する。
 * 境界で先行取得した窓はその時刻から使い、期限切れ後に現行番組が欠けた局があれば
 * 現在時刻を含む窓へ追いつく（`live-program-boundary.test.tsx`「他局に長時間番組が残っていても、遅延後の各局の放送中番組を一覧に出す」）。
 */
function cachedProgramWindowAnchor(
  queryClient: QueryClient,
  sites: readonly string[],
  services: readonly SiteService[],
  nowMs: number,
): number {
  const programsByAnchor = new Map<number, SiteProgram[]>()
  for (const site of sites) {
    for (const [queryKey, data] of queryClient.getQueriesData<Awaited<ReturnType<typeof listPrograms>>>({
      queryKey: getListProgramsQueryKey(site),
    })) {
      const params = queryKey[1] as ListProgramsParams | undefined
      if (params === undefined || params.service !== undefined) continue
      const startMs = Date.parse(params.start)
      const endMs = Date.parse(params.end)
      if (!Number.isFinite(startMs) || endMs - startMs !== programWindowMs || startMs > nowMs) continue
      const programs = programsByAnchor.get(startMs) ?? []
      programs.push(...(unwrap(data) ?? []).map((program) => ({ ...program, site })))
      programsByAnchor.set(startMs, programs)
    }
  }

  const anchors = [...programsByAnchor.keys()]
  if (anchors.length === 0) return Math.floor(nowMs / programWindowMs) * programWindowMs

  const anchor = Math.max(...anchors)
  if (nowMs < anchor + programWindowMs) return anchor

  const airingServiceKeys = new Set(
    (programsByAnchor.get(anchor) ?? [])
      .filter((program) => isAiring(program.startAt, program.endAt, nowMs))
      .map((program) => siteServiceKey(program.site, program.networkId, program.serviceId)),
  )
  const allServicesHaveAiringProgram = services
    .filter((service) => service.hasPrograms)
    .every((service) => airingServiceKeys.has(siteServiceKey(service.site, service.networkId, service.serviceId)))
  if (allServicesHaveAiringProgram) return anchor

  return Math.floor(nowMs / programWindowMs) * programWindowMs
}

/**
 * latestCachedWindowData は、現在の窓の応答待ちの間に出す表示用の旧窓データを返す。
 * `beforeStartMs` より前に始まる窓のうち、データを持つ最新のものを選ぶ。窓の選択（anchor）
 * には使わない。呼び出し側は必ず現在の時計で `isAiring` を判定する。旧窓の時刻で
 * 判定すると、終了済みの番組を放送中として出す
 * （`live-program-boundary.test.tsx`「境界窓の prefetch が間に合わない間も、続いている番組の行は残し、終了済みの番組は出さない」）。
 */
function latestCachedWindowData(
  queryClient: QueryClient,
  site: string,
  beforeStartMs: number,
  matches: (params: ListProgramsParams, startMs: number, endMs: number) => boolean,
): ProgramListItem[] | undefined {
  let latestStartMs = Number.NEGATIVE_INFINITY
  let latest: ProgramListItem[] | undefined
  for (const [queryKey, data] of queryClient.getQueriesData<Awaited<ReturnType<typeof listPrograms>>>({
    queryKey: getListProgramsQueryKey(site),
  })) {
    const params = queryKey[1] as ListProgramsParams | undefined
    const programs = unwrap(data)
    if (params === undefined || programs === undefined) continue
    const startMs = Date.parse(params.start)
    const endMs = Date.parse(params.end)
    if (!Number.isFinite(startMs) || startMs >= beforeStartMs || startMs <= latestStartMs) continue
    if (!matches(params, startMs, endMs)) continue
    latestStartMs = startMs
    latest = programs as ProgramListItem[]
  }
  return latest
}

/** programWindowStaleTime は窓の終端までキャッシュを fresh に保つ（境界の prefetch テスト）。 */
function programWindowStaleTime(
  queryClient: QueryClient,
  site: string,
  params: ListProgramsParams,
  nowMs: number,
): number {
  const dataUpdatedAt = queryClient.getQueryState(getListProgramsQueryKey(site, params))?.dataUpdatedAt
  return Math.max(0, Date.parse(params.end) - (dataUpdatedAt || nowMs))
}

/**
 * programWindowGcTime は予定窓の query を起動時刻まで cache に保持する
 * （`live-program-boundary.test.tsx` の長い境界テスト）。
 */
function programWindowGcTime(queryClient: QueryClient, activationAtMs: number, nowMs: number): number {
  const configuredGcTimeMs = queryClient.getDefaultOptions().queries?.gcTime ?? tanstackDefaultQueryGcTimeMs
  if (configuredGcTimeMs === Number.POSITIVE_INFINITY) return configuredGcTimeMs
  return Math.min(
    maxQueryGcTimeMs,
    Math.max(configuredGcTimeMs, activationAtMs + programWindowMs - nowMs),
  )
}

/**
 * LivePage はライブ視聴画面（M4-4。選択と視聴開始の分離は M7-1。録画予約による
 * 中断予測は M7-2）。
 *
 * 「チャンネル一覧から選んでブラウザ再生、画質切り替え程度で良い」
 * （docs/frontend.md §ライブ視聴）という方針どおり、機能は絞る。画質（プロファイル）
 * は `GET /api/live-profiles` の一覧から選ぶ（issue #869）。一覧が 0 件・1 件の
 * ときはセレクタを出さない --- 選ぶ余地が無いコントロールは「機能しない
 * コントロール」である（issue #209 と同じ規律）。
 *
 * 選択中のチャンネルは `?service=<Service.id>` に持つ（`/programs` /
 * `/recordings` の絞り込みと同じ id 空間。issue #438）。一覧に無い id は
 * `pickInitialService`（`lib/live.ts`）が番組を持つ先頭のサービスへ落とす。
 * これにより特定チャンネルへの直リンクが作れる。チャンネルを切り替える
 * ナビゲーションは `replace` にし、ザッピングでブラウザ履歴が積み上がらない
 * ようにする。
 *
 * **「選ぶ」と「流す」を別のタップに分ける（issue #234 M7-1）。** チャンネルを
 * 選ぶこと自体は probe もセッション（チューナー確保 + ffmpeg 起動）も起こさない
 * ---「いま放送中」の表示とチャンネル種別だけを見せ、`LivePlayer` は「再生」ボタンを
 * 押すまでマウントしない。確認ダイアログは使わない --- 選択状態の画面そのものが
 * 値札であり、再生は 1 タップで足りる（ダイアログを重ねると、チューナーが有限で
 * ないデスクトップ LAN の利用者にまで摩擦を強いる。docs/frontend.md
 * §ライブ視聴「選択と視聴開始の分離」参照）。
 *
 * デバウンスは持たない。以前はザッピングのたびに probe / セッションが走っていた
 * ため「通り過ぎたチャンネル」を掴まないための緩和として 400ms のデバウンスを
 * 挟んでいたが、選択自体がコスト 0 になった今はデバウンスする対象（probe /
 * セッション開始）がチャンネル選択の瞬間には発生しない。デバウンスの存在理由が
 * 消えたので削除した（issue #234 の受け入れ 4）。
 */
export function LivePage() {
  const liveCapability = useLiveCapability()
  const {
    siteServices,
    sites,
    isPending: servicesPending,
    isError: servicesError,
  } = useAllSitesServices()
  const routeSearch = useRouteSearch({ from: '/live' })
  const liveProfilesQuery = useListLiveProfiles()

  const orderedServices = useMemo(() => orderServices(siteServices), [siteServices])
  const groups = useMemo(() => groupByChannelType(orderedServices), [orderedServices])

  // 選択の同定は `Service.id`（合成 id）そのもので行う（`lib/live.ts` の
  // `pickInitialService` と同じフォールバック規則。SI の `serviceId` 単独では network をまたぐと
  // 一意でない（issue #291）が、`Service.id` は合成の時点で解消されている。
  const selectedService = useMemo(
    () => pickInitialService(orderedServices, routeSearch.service, routeSearch.site),
    [orderedServices, routeSearch.service, routeSearch.site],
  )
  const selectedKey =
    selectedService === undefined
      ? undefined
      : siteServiceKey(selectedService.site, selectedService.networkId, selectedService.serviceId)

  // 画質（プロファイル）の一覧（issue #869）。**一覧は実行時に来るデータ**なので、
  // `?profile=` の実在判定はここでしかできない（`routes.tsx` の `validateSearch` は
  // 形だけを見る）。`explicitProfile` は URL が明示的に持っている「有効な」値で、
  // 未知の名前は `undefined` に落ちる --- streamer は未知の名前を 400 で返すので
  // （`internal/streamer/live.go` の `Playlist`）、旧ブックマーク・綴り違いの
  // 共有リンクをエラー画面にしない。
  //
  // **既定はサーバー側の先頭**で、フロントで並びを変えない。
  // URL には明示的に選んだ値だけを載せる（既定を URL に書き戻さない）。
  //
  // **`LivePlayer` に渡すのは `explicitProfile` であって、ここで導出した既定ではない
  // （レビュー指摘）。** 既定を渡すと、一覧が「再生」を押した後に届いたときに
  // `undefined → 'hd'` に変わって probe の effect が再実行され、`<video>` が
  // 作り直される = **先頭から再生し直し**になる（実測: `/api/live-profiles` を
  // 保留したまま再生を押すと playlist 要求が 2 件飛ぶ）。`?profile=` を省略した
  // ときのサーバー側の既定も同じ先頭プロファイルなので、`undefined` のままで
  // 挙動は変わらない（`docs/frontend/live.md`「既定は URL に書き戻さない」と同じ理由）。
  const liveProfiles = useMemo(() => unwrap(liveProfilesQuery.data) ?? [], [liveProfilesQuery.data])
  const explicitProfile = useMemo(
    () => validLiveProfile(liveProfiles, routeSearch.profile),
    [liveProfiles, routeSearch.profile],
  )
  // autoQuality は停滞時に自動で下げた先（issue #871）と、**それを下げた再生の
  // 同定**（`playingKey`）である。**URL には書かない。** 書き戻すと「利用者が
  // 明示的に選んだ」のと同じ形になり、その場の回線事情が共有リンクに焼き付く。
  // さらに **`?profile=` の有無がそのまま「明示選択かどうか」の状態**になるので、
  // 手で選び直したら自動が止まる、が追加コードなしで成立する（選び直すと
  // `?profile=` が付く）。
  //
  // **画質そのものはチャンネルを切り替えても保つ**（既存の決定。画質は「この局」
  // ではなく「この端末の回線」の性質である）。**通知は保たない** --- 再生の同定を
  // 持つのはそのためで、切り替えた先のチャンネルで「映像が止まったため下げました」
  // と言うのは事実と食い違う。
  //
  // **一覧に照合する**（`validLiveProfile`）。`GET /api/live-profiles` は実行時に
  // 入れ替わりうるので、消えたプロファイルを `LivePlayer` に渡すと
  // streamer が 400（`unknown live profile`）を返す。
  const [autoQuality, setAutoQuality] = useState<{ name: string; key: string | null } | null>(null)
  const autoProfile = validLiveProfile(liveProfiles, autoQuality?.name)
  // **`LivePlayer` に渡すのは `explicitProfile ?? autoProfile`** である。どちらも
  // `undefined` のときは `undefined` を渡す（= `?profile=` を付けない = サーバー側の
  // 既定）。**導出した既定（先頭）をここで渡してはならない** --- 一覧が遅れて
  // 届くと `undefined → 'hd'` に変わって probe の effect が再実行され、
  // 再生が先頭からやり直しになる（`web/e2e/live.mjs` ⑨ が実ブラウザで見ている）。
  const effectiveProfile = explicitProfile ?? autoProfile

  // **URL が画質を名指ししているときだけ、一覧の到着を待ってから再生させる。**
  // 上の理由と同じ窓を塞ぐためである --- 名指しされた値の実在は一覧が無いと
  // 確かめられないので、待たずに再生を始めると `undefined → 'sd'` の変化で
  // 再生がやり直しになる。**名指しが無いときは待たない** --- 一覧は再生の前提
  // 条件ではない（取得に失敗しても既定のプロファイルで再生できる）。
  const waitingForProfileList =
    routeSearch.profile !== undefined && liveProfilesQuery.isPending

  // 画質を変えるのは URL の更新だけにする（`LivePlayer` は key で作り直さない）。
  // **切替はセッションを作り直さない** --- 1 サービスの ffmpeg 1 本が全プロファイルを
  // 同時に出力しており、同じセッションの別プレイリストを取るだけである
  // （docs/api/media.md §資源同定）。`playingKey` を触らないので、再生の同意を
  // 取り直す操作にはならない（`replace` は画質を変えるたびに履歴を積まないため）。
  const navigate = useNavigate({ from: '/live' })
  const selectProfile = (name: string) => {
    void navigate({
      search: { ...routeSearch, profile: name },
      replace: true,
    })
  }

  // 音声（issue #870）。**選択はプレイヤーの中だけで効く** --- streamer は標準 /
  // 主 / 副の 3 本を常に出しているので、選んでもプレイリストの取り直しも
  // セッションの作り直しも起きず、同じチャンネルを見ている他の視聴者にも影響しない。
  const selectAudio = (value: string | undefined) => {
    void navigate({
      search: { ...routeSearch, audio: validLiveAudio(value) },
      replace: true,
    })
  }

  // playingKey は「再生」ボタンで明示的に視聴を始めたチャンネルの `Service.id`
  // （`serviceId` 単独では不足 --- 同じ
  // `serviceId` を持つ別 network のチャンネルへ切り替えたときに「同じチャンネル」
  // と誤認して再生状態を引き継がないため）。`null` なら未再生（選択状態）。
  // **選択（selectedKey）と一致するときだけ再生中とみなす** --- 直リンク・
  // ブックマークで来た場合（issue #234 の含むもの 3）も、チャンネル一覧で別の
  // チャンネルへ切り替えた場合も、同意はチャンネルごとに 1 回ずつ必要というのが
  // 構造で同意を取る設計の要点。
  //
  // **この判定は effect ではなくレンダー中に行う（React の「レンダー中に state を
  // 調整する」パターン）。** 当初は `useEffect(() => setIsPlaying(false),
  // [selectedServiceId])` で「選択が変わったら false に戻す」を実装していたが、
  // これは 1 コミットぶん透過的にバグる --- passive effect は子（LivePlayer）→親
  // （LivePage）の順に走るため、チャンネルを A→B へ切り替えた直後のコミットでは
  // 「`selectedServiceId` は B に変わっているが `isPlaying` はまだ前の値（true）」
  // という状態で一度レンダーされ、その 1 回だけ `<LivePlayer serviceId={B}>` が
  // マウントされて probe（チューナー確保 + ffmpeg 起動）を投げてしまう ---
  // その直後に `LivePage` 側の reset effect が走って `isPlaying` を false に戻し
  // `LivePlayer` は unmount されるが、**このコミットで実際に飛んだネットワーク要求
  // 自体は取り消せない**（`internal/streamer/session.go` のセッションは
  // `context.WithCancel(context.Background())` で回るため、クライアント側の
  // `AbortController.abort()` はセッション自体を止めない）。押していないチャンネルの
  // チューナー + ffmpeg が idle GC まで 30〜45 秒残る（レビューでの指摘。jsdom と
  // 実ブラウザ（`rokuban server --roles api` の実バイナリ）の両方で実際に
  // `/live/playlist.m3u8` への fetch が飛ぶことを確認された）。
  //
  // レンダー中に判定すれば、`selectedServiceId` が変わった**その場のレンダーで**
  // 「再生中でない」が確定するので、`<LivePlayer>` が異なる serviceId で透過的に
  // マウントされる中間コミット自体が存在しない。
  const [playingKey, setPlayingKey] = useState<string | null>(null)
  if (playingKey !== null && playingKey !== selectedKey) {
    setPlayingKey(null)
    // 画質（autoQuality.name）は回線の性質として保つが、通知の同定だけは
    // チャンネル切替で切る。元のチャンネルへ戻って再生したときに、過去の通知を
    // 「この再生で下げた」と誤表示しないためである。
    if (autoQuality !== null && autoQuality.key !== null) {
      setAutoQuality({ name: autoQuality.name, key: null })
    }
  }
  const isPlaying = playingKey !== null && playingKey === selectedKey

  // 自動で下げた先の 1 件（**この再生で下げたときだけ**。下げた後で一覧から
  // 消えていれば `undefined`）。通知に出す表示名（`sd（480p）`）のために高さも
  // 要るので、名前ではなく一覧の 1 件を持つ。
  const autoDowngradedProfile =
    explicitProfile === undefined &&
    autoQuality !== null &&
    autoQuality.key === playingKey &&
    autoProfile !== undefined
      ? liveProfiles.find((p) => p.name === autoProfile)
      : undefined
  const [visibleDowngradeNotice, setVisibleDowngradeNotice] = useState<string | null>(null)
  useEffect(() => {
    if (visibleDowngradeNotice === null) return
    const timer = window.setTimeout(() => setVisibleDowngradeNotice(null), 5_000)
    return () => window.clearTimeout(timer)
  }, [visibleDowngradeNotice])

  // 停滞したときに 1 段下げる（issue #871）。`LivePlayer` から呼ばれ、
  // `true` を返すと「引き取った」= エラー表示に落ちない。
  //
  // **明示選択のときは下げない。** 利用者が選んだ画質を勝手に変えない
  // （`onStalled` はまだ渡す --- エラー表示に落ちるかどうかは `LivePlayer` 側の
  // 「下げられたか」で決まる）。
  //
  // **一覧がまだ届いていないときは `'wait'`。** `liveProfiles` が空だと
  // `nextLowerProfile` は「下げ先が無い」と同じ `undefined` を返すので、そのまま
  // `false` にすると**その再生では二度と試さない**（hls.js 経路の観測は一度
  // 判定すると止まる）。ここで区別して返すと、一覧の到着後の次の刻みで再判定される。
  const handleStalled = (): StallHandling => {
    if (explicitProfile !== undefined) return false
    // **判断材料は「成功した一覧を持っているか」であって、クエリの状態ではない。**
    // 未着（`isPending`）と初回の取得失敗（ネットワーク断・5xx。`api/client.ts` の
    // `customInstance` は非 2xx を throw する）はどちらも一覧を持っていないので
    // `'wait'` にする --- `false` を返すと観測が `done` になり、その再生では以後の
    // 停滞で二度と試さない。**逆に、再取得が失敗しても前回の一覧は残る**
    // （TanStack Query v5 は `data` を保ったまま `isError` を立てる）ので、
    // `isError` を見て `'wait'` にすると、手元に一覧があるのに降格しなくなる
    // （回線が不安定なままタブに戻ったとき = まさに停滞が起きる状況で起きる）。
    if (unwrap(liveProfilesQuery.data) === undefined) return 'wait'
    const next = nextLowerProfile(liveProfiles, effectiveProfile)
    if (next === undefined) return false
    setAutoQuality({ name: next, key: playingKey })
    setVisibleDowngradeNotice(next)
    return true
  }

  // diagnostics は遅延・バッファの計器（issue #476）。値の取得は `LivePlayer`
  // が担うが、表示は再生操作バーのライブ表示の隣に置くのでこちらで持つ
  // （`LivePlayer` の `onDiagnostics` コールバック prop から受け取る）。
  // `isPlaying` が false になった瞬間にレンダー中で捨てる --- playingKey と
  // 同じ理由（上のコメント参照）で、effect の cleanup 待ちにすると
  // チャンネル切り替えの 1 コミットぶん古い値が表示されうる。
  const [diagnostics, setDiagnostics] = useState<LiveDiagnostics | null>(null)
  if (!isPlaying && diagnostics !== null) {
    setDiagnostics(null)
  }

  // 表示 tick と境界 wake は同じ use-now ストアを使う。先に読むスナップショットで窓を
  // 選び、後の購読に次の境界を渡すことで、別の interval / timeout を持たない。
  const clockNowMs = useNow({ intervalMs: scheduleClockTickMs })
  const queryClient = useQueryClient()
  const programWindowAnchor = cachedProgramWindowAnchor(queryClient, sites, siteServices, clockNowMs)
  const window_ = useMemo(() => currentProgramWindow(programWindowAnchor), [programWindowAnchor])
  const siteProgramQueries = useQueries({
    queries: sites.map((site) => getListProgramsQueryOptions(site, window_, {
      query: {
        gcTime: programWindowGcTime(queryClient, programWindowAnchor, clockNowMs),
        staleTime: programWindowStaleTime(queryClient, site, window_, clockNowMs),
      },
    })),
  })
  // 現在の窓の応答待ちの間は、その site の旧窓の番組を現在の時計で絞って出す。続いている番組の
  // 行は残り、境界で始まる番組の行だけが応答まで空になる。全行を空にすると遅い回線で一覧が縮む。
  // 境界 wake も表示に使う旧窓から求める。放送中に絞る前なら、開始予定も落とさない。
  const displayPrograms = useMemo(() => sites.flatMap((site, index) => {
    const data = unwrap(siteProgramQueries[index]?.data)
      ?? latestCachedWindowData(queryClient, site, programWindowAnchor, (params, startMs, endMs) =>
        params.service === undefined && endMs - startMs === programWindowMs)
      ?? []
    return data.map((program) => ({ ...program, site }))
  }), [programWindowAnchor, queryClient, siteProgramQueries, sites])
  const scheduledPrograms = useMemo(() => displayPrograms.filter(
    (program) => isAiring(program.startAt, program.endAt, clockNowMs),
  ), [displayPrograms, clockNowMs])
  const programByService = useMemo(() => new Map(scheduledPrograms.map((program) => [
    siteServiceKey(program.site, program.networkId, program.serviceId),
    program,
  ])), [scheduledPrograms])
  const nextRefresh = useMemo(
    () => nextProgramRefreshMs(displayPrograms, clockNowMs, Date.parse(window_.end)),
    [clockNowMs, displayPrograms, window_.end],
  )
  const nowMs = useNow({ intervalMs: scheduleClockTickMs, wakeAtMs: nextRefresh })
  const selectedServiceSite = selectedService?.site
  const selectedServiceId = selectedService?.id

  // 予定境界の窓は先に取得し、境界時刻そのものを query key にする。先行取得が間に合わない
  // 間は、旧窓の番組のうち現在の時計で放送中のものだけを出す（上の `scheduledPrograms`）。
  useEffect(() => {
    const nextWindow = currentProgramWindow(nextRefresh)
    for (const site of sites) {
      const now = Date.now()
      const gcTime = programWindowGcTime(queryClient, nextRefresh, now)
      const staleTime = programWindowStaleTime(queryClient, site, nextWindow, now)
      void queryClient.prefetchQuery(getListProgramsQueryOptions(site, nextWindow, {
        query: { gcTime, staleTime },
      }))
    }
    if (selectedServiceSite !== undefined && selectedServiceId !== undefined) {
      const params = {
        start: new Date(nextRefresh - selectedProgramWindowMs).toISOString(),
        end: new Date(nextRefresh + selectedProgramWindowMs).toISOString(),
        service: [selectedServiceId],
      }
      const now = Date.now()
      const gcTime = programWindowGcTime(queryClient, nextRefresh, now)
      const staleTime = programWindowStaleTime(queryClient, selectedServiceSite, params, now)
      void queryClient.prefetchQuery(getListProgramsQueryOptions(selectedServiceSite, params, {
        query: { gcTime, staleTime },
      }))
    }
  }, [nextRefresh, queryClient, selectedServiceId, selectedServiceSite, sites])

  const selectedProgramParams = (anchor: number): ListProgramsParams => ({
    start: new Date(anchor - selectedProgramWindowMs).toISOString(),
    end: new Date(anchor + selectedProgramWindowMs).toISOString(),
    // 組で渡す --- `serviceId` は network をまたぐと一意でない（issue #291）。
    service: selectedService ? [selectedService.id] : undefined,
  })
  const selectedParams = selectedProgramParams(programWindowAnchor)
  const nowPlayingQuery = useListPrograms(
    selectedService?.site ?? '',
    selectedParams,
    {
      query: {
        enabled: selectedService !== undefined,
        gcTime: programWindowGcTime(queryClient, programWindowAnchor, clockNowMs),
        staleTime: selectedService === undefined
          ? 0
          : programWindowStaleTime(queryClient, selectedService.site, selectedParams, clockNowMs),
      },
    },
  )
  // 応答待ちの間は同じ site・同じ service の旧窓だけをフォールバックにする。チャンネルを
  // 切り替えた直後に前のチャンネルの番組を出さないためである。
  const selectedPrograms = useMemo(
    () => unwrap(nowPlayingQuery.data) as ProgramListItem[] | undefined
      ?? (selectedService === undefined
        ? undefined
        : latestCachedWindowData(queryClient, selectedService.site, programWindowAnchor, (params, startMs, endMs) =>
          params.service?.length === 1
          && params.service[0] === selectedService.id
          && endMs - startMs === 2 * selectedProgramWindowMs))
      ?? [],
    [nowPlayingQuery.data, programWindowAnchor, queryClient, selectedService],
  )
  const selectedScheduled = useMemo(
    () => scheduledProgramAt(selectedPrograms, nowMs),
    [selectedPrograms, nowMs],
  )
  const nowPlaying = selectedScheduled?.program
  const nowPlayingOverrun = selectedScheduled?.overrun ?? false
  const nextProgram = useMemo(() => {
    return selectedPrograms
      .filter((program) => Date.parse(program.startAt) > nowMs)
      .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt))[0]
  }, [selectedPrograms, nowMs])
  const selectedRecordingId = nowPlaying?.recordingId
  const [playback, setPlayback] = useState<
    | { source: 'live' }
    | {
        source: 'recording-hls'
        target: {
          site: string
          recordingId: number
          recording: Recording
          profile: string
          startSeconds: number
          /** 録画を始めたときの番組の時刻。番組が替わっても軸は始めた番組のまま保つ。 */
          programmeStartAt: string
          programmeEndAt: string
        }
      }
  >({ source: 'live' })
  const playbackRef = useRef(playback)
  const updatePlayback = useCallback((next: typeof playback) => {
    playbackRef.current = next
    setPlayback(next)
  }, [])
  // 再生元がライブでなくなった瞬間にも、レンダー中で計器の値を捨てる。`onDiagnostics` を
  // 外す commit では、`LivePlayer` の cleanup から `null` が届かないことがある。届かないと、
  // ライブへ戻った最初の commit に前回の値が出る（`live.test.tsx`「ライブから録画へ替えて戻ると、前回の計器の値を出さない」）。
  if (playback.source !== 'live' && diagnostics !== null) {
    setDiagnostics(null)
  }
  const recordingQueryId = playback.source === 'recording-hls'
    ? playback.target.recordingId
    : selectedRecordingId
  const selectedRecordingQuery = useGetRecording(recordingQueryId ?? 0, {
    query: {
      enabled: isPlaying && recordingQueryId !== undefined,
      queryKey: recordingDetailQueryKey(recordingQueryId ?? 0),
    },
  })
  const queriedRecording = unwrap(selectedRecordingQuery.data)
  // 録画中の世代切り替えでは hlsPlayback が一時的に空になる。詳細 API の最新値を使いつつ、
  // その間は開始時の録画と HLS URL を保持して、プレイヤーを外さない。
  const selectedRecording = queriedRecording ?? (
    playback.source === 'recording-hls' ? playback.target.recording : undefined
  )
  const playbackRecording = playback.source === 'recording-hls'
    ? selectedRecording?.id === playback.target.recordingId
      ? selectedRecording
      : playback.target.recording
    : undefined
  // 空の間は、次の世代が来る見込みのとき（isRecordingHlsGenerationGap）だけ開始時の URL を保つ。
  // 失敗・キャンセルなどで空なら URL を保たず、プレイヤーを外して選択状態に戻す。
  const playbackHlsEntries = playback.source === 'recording-hls'
    ? playbackRecording === undefined || playbackRecording.hlsPlayback.length > 0
      || !isRecordingHlsGenerationGap({
        status: playbackRecording.status,
        ingestState: playbackRecording.ingest?.state,
        hasHlsPlayback: false,
        isTrashed: playbackRecording.deletedAt != null,
      })
      ? playbackRecording?.hlsPlayback ?? []
      : playback.target.recording.hlsPlayback
    : []
  const selectedPlaybackHls = playback.source === 'recording-hls'
    ? playbackHlsEntries.find(({ profile }) => profile === playback.target.profile) ?? playbackHlsEntries[0]
    : undefined
  const playbackProfile = playback.source === 'recording-hls'
    ? playbackHlsEntries.find(({ profile }) => profile === playback.target.profile)?.profile
      ?? playbackHlsEntries[0]?.profile
      ?? playback.target.profile
    : undefined
  const startRecordingHLS = (startSeconds: number) => {
    const selectedHls = selectedRecording?.hlsPlayback.find(({ profile }) => profile === effectiveProfile)
      ?? selectedRecording?.hlsPlayback[0]
    if (!nowPlaying || selectedRecordingId === undefined || !selectedRecording?.startedAt || !selectedHls) return
    updatePlayback({
      source: 'recording-hls',
      target: {
        site: selectedService?.site ?? 'default',
        recordingId: selectedRecordingId,
        recording: selectedRecording,
        profile: selectedHls.profile,
        startSeconds,
        programmeStartAt: nowPlaying.startAt,
        programmeEndAt: nowPlaying.endAt,
      },
    })
  }
  const onStartOver = () => {
    startRecordingHLS(0)
  }
  const onLiveProgramSeek = (programSeconds: number) => {
    if (!nowPlaying || selectedRecordingId === undefined || !selectedRecording?.startedAt || selectedRecording.hlsPlayback.length === 0) return
    const timeline = recordingTimeline(selectedRecording, {
      nowMs,
      programmeStartAt: nowPlaying.startAt,
      programmeEndAt: nowPlaying.endAt,
      programSeconds,
    })
    const liveEdgeSeconds = Math.max(0, (nowMs - Date.parse(nowPlaying.startAt)) / 1000)
    if (!isRecordedProgramOffset(programSeconds, timeline.recordingHeadSeconds, liveEdgeSeconds)) return
    const offset = timeline.programRecordingOffsetSeconds
    if (offset === null) return
    startRecordingHLS(offset)
  }
  const onRecordingPlaybackError = useCallback(async (positionSeconds: number | undefined) => {
    const requestedPlayback = playbackRef.current
    if (requestedPlayback.source !== 'recording-hls') return false
    const recordingId = requestedPlayback.target.recordingId
    try {
      // SSE はヒントなので、410 後は REST から世代の最新状態を取り直す。
      const response = await getRecording(recordingId)
      const latest = unwrap(response)
      if (!latest || latest.id !== recordingId) return false
      queryClient.setQueryData(recordingDetailQueryKey(recordingId), response)
      if (playbackRef.current !== requestedPlayback) return false

      const previousHls = requestedPlayback.target.recording.hlsPlayback
      const nextHls = latest.hlsPlayback.find(({ profile }) => profile === requestedPlayback.target.profile)
        ?? latest.hlsPlayback[0]
      const previousMasterUrl = previousHls.find(({ profile }) => profile === requestedPlayback.target.profile)?.masterUrl
        ?? previousHls[0]?.masterUrl
      const fallbackRecording = latest.hlsPlayback.length > 0
        ? latest
        : { ...latest, hlsPlayback: previousHls }
      if (nextHls && nextHls.masterUrl !== previousMasterUrl) {
        updatePlayback({
          ...requestedPlayback,
          target: {
            ...requestedPlayback.target,
            recording: fallbackRecording,
            profile: nextHls.profile,
            startSeconds: positionSeconds ?? requestedPlayback.target.startSeconds,
          },
        })
        return true
      }
      if (fallbackRecording !== requestedPlayback.target.recording) {
        updatePlayback({ ...requestedPlayback, target: { ...requestedPlayback.target, recording: fallbackRecording } })
      }
      // 世代を作り直している間は hlsPlayback が一時的に空になる。以前の URL は
      // プレイヤーから外さず、次の recordings SSE で新世代が届くまで位置と再生意図を
      // LivePlayer に保持させる（ここで false を返すと error teardown が media を 0 秒へ戻す）。
      // 失敗・キャンセルなどで空なら次の世代は来ないので、false を返してエラーを表示する。
      return isRecordingHlsGenerationGap({
        status: latest.status,
        ingestState: latest.ingest?.state,
        hasHlsPlayback: latest.hlsPlayback.length > 0,
        isTrashed: latest.deletedAt != null,
      })
    } catch {
      return false
    }
  }, [queryClient, updatePlayback])
  const livePlayerModeProps = playback.source === 'recording-hls'
    ? playbackRecording && selectedPlaybackHls
      ? {
        mode: 'recording-hls' as const,
        site: playback.target.site,
        recordingId: playback.target.recordingId,
        recordingDurationMs: recordingPlaybackDurationMs(playbackRecording, nowMs),
        liveRecording: recordingTimeline(playbackRecording, {
          nowMs,
          programmeStartAt: playback.target.programmeStartAt,
          programmeEndAt: playback.target.programmeEndAt,
        }),
        recordingHlsUrl: selectedPlaybackHls.masterUrl,
        recordingHlsStartSeconds: playback.target.startSeconds,
        recordingSeekTilesUrl: playbackRecording.media.seekTilesUrl,
        onRecordingPlaybackError,
        onReturnLive: () => updatePlayback({ source: 'live' }),
      }
      : null
    : selectedService === undefined ? null : {
        mode: 'live' as const,
        site: selectedService.site,
        networkId: selectedService.networkId,
        serviceId: selectedService.serviceId,
        liveProgram: nowPlaying ? {
          startAt: nowPlaying.startAt,
          endAt: nowPlaying.endAt,
          nowMs,
          recordingId: selectedRecording?.hlsPlayback.length ? selectedRecordingId : undefined,
          recordingStartedAt: selectedRecording?.hlsPlayback.length ? selectedRecording?.startedAt : undefined,
        } : undefined,
        onLiveProgramSeek: selectedRecording?.hlsPlayback.length ? onLiveProgramSeek : undefined,
        onStartOver: selectedRecording?.hlsPlayback.length ? onStartOver : undefined,
        liveDiagnostics: diagnostics ? formatLiveDiagnostics(diagnostics) : undefined,
        liveNotice: visibleDowngradeNotice === autoDowngradedProfile?.name && autoDowngradedProfile
          ? `映像が止まったため、画質を ${liveProfileLabel(autoDowngradedProfile)}に下げました`
          : undefined,
      }

  const selectPlaybackProfile = (name: string) => {
    if (playback.source === 'recording-hls') {
      const selectedHls = playbackHlsEntries.find((entry) => entry.profile === name)
      if (!selectedHls) return
      updatePlayback({
        ...playback,
        target: { ...playback.target, profile: selectedHls.profile },
      })
      return
    }
    selectProfile(name)
  }

  // 録画予約による中断予測（M7-2, issue #235）。
  //
  // `Reservation.channelType`（program_snapshots 由来。issue #440）を視聴対象の
  // `Service.channelType` と直接比較するだけで判定できるため、EPG を経由した
  // programId の突き合わせは不要（`lib/live-interruption.ts` の冒頭コメント参照）。
  //
  // 予約一覧は絞り込みパラメータを持たない（`GET /api/reservations` は全サイトを
  // 返す。docs/api.md）。SSE の `reservations` トピックは既にこのクエリキーの
  // 接頭辞（`/api/reservations`）を invalidate するので、専用トピックは作らない
  // （`lib/events.ts` の `queryGroups` の reservations。容量バッジと同じ判断）。
  const reservationsQuery = useListReservations()
  const reservations = useMemo(() => unwrap(reservationsQuery.data) ?? [], [reservationsQuery.data])
  const interruptingReservation = useMemo(
    () =>
      selectedService === undefined
        ? null
        : upcomingInterruptingReservation(
            reservations,
            selectedService.site,
            selectedService.channelType,
            nowMs,
          ),
    [reservations, selectedService, nowMs],
  )
  const selectedProgramRemaining = nowPlaying
    ? remainingProgramMinutes(nowPlaying.endAt, nowMs)
    : null

  return (
    <>
      <PageHeader title="ライブ" />

      {/* 能力 API の 4 状態を潰さずに出し分ける（issue #209 のレビュー指摘）。
          「無効です」と原因を名指しできるのは disabled を実際に受け取ったとき
          だけで、pending / unknown で同じ文言を出すと、live.enabled: true の
          デプロイで能力 API が瞬断しただけでも「設定が無効」と嘘をつく。 */}
      {liveCapability === 'pending' ? (
        <ListSkeleton />
      ) : liveCapability === 'unknown' ? (
        <ErrorState>ライブ視聴が利用できるかを確認できませんでした</ErrorState>
      ) : liveCapability === 'disabled' ? (
        // 主ナビからは消えているので通常ここには来ないが、直リンク・ブックマーク・
        // 戻る操作では来る（issue #209 の受け入れ 2）。何も言わずに再生を試すと
        // プレイリストが 404 になるだけで、原因（サーバー設定）に辿り着けない。
        <EmptyState>
          <p>この環境ではライブ視聴が無効です</p>
          <p className="mt-1 text-muted-foreground">
            サーバーの設定（<code>live.enabled</code>）で有効にすると使えます
          </p>
        </EmptyState>
      ) : servicesError ? (
        <ErrorState>チャンネル一覧の取得に失敗しました</ErrorState>
      ) : servicesPending ? (
        <ListSkeleton />
      ) : waitingForProfileList ? (
        // URL が画質を名指ししているときだけ、一覧の到着を待つ（上の
        // `waitingForProfileList`）。ここで再生を許すと、一覧の到着で
        // `LivePlayer` の `profile` が変わって再生が先頭からやり直しになる。
        <ListSkeleton />
      ) : orderedServices.length === 0 ? (
        <EmptyState>チャンネルがありません</EmptyState>
      ) : selectedService === undefined ? (
        // pickInitialService はサービスが 1 件以上あれば必ず何かを返すので
        // ここには来ないはずだが、型上 undefined を許すため防御的に置く
        <EmptyState>チャンネルを選んでください</EmptyState>
      ) : (
        <div className="flex flex-col gap-4 p-4 lg:flex-row lg:items-start lg:gap-5">
          {/* max-w の 25rem は映像の下に積む縦の予算: ページ見出し（約 72px）・p-4 の上下・
              局名/番組名/時刻の 3 行。映像と 3 行が初期 viewport に収まることは e2e/design-layout.mjs が測る */}
          <div
            className="flex min-w-0 flex-1 flex-col gap-2 lg:sticky lg:w-[calc(100%-18rem-1.25rem)] lg:max-w-[max(24rem,calc((100dvh-25rem)*16/9))] lg:flex-none"
            style={{
              top: 'calc(var(--sticky-banners-height, 0px) + var(--page-header-height, 0px))',
            }}
          >
            {/* oxlint-disable-next-line react/refs -- LivePlayer はこの復旧コールバックをレンダー中ではなく、メディアエラーの後に呼ぶ。 */}
            {isPlaying && livePlayerModeProps !== null ? (
              <LivePlayer
                {...livePlayerModeProps}
                profile={playback.source === 'recording-hls' ? playbackProfile ?? effectiveProfile : effectiveProfile}
                audio={routeSearch.audio}
                availableProfiles={playback.source === 'recording-hls'
                  ? playbackHlsEntries.map(({ profile }) => ({ name: profile }))
                  : liveProfiles.map((profile) => ({
                      ...profile,
                      label: `${liveProfileLabel(profile)}${autoDowngradedProfile?.name === profile.name ? ' · 自動で下げた' : ''}`,
                    }))}
                onProfileChange={selectPlaybackProfile}
                onAudioChange={selectAudio}
                onStalled={playback.source === 'live' ? handleStalled : undefined}
                onDiagnostics={playback.source === 'live' ? setDiagnostics : undefined}
              />
            ) : (
              <LiveSelectionPreview
                serviceName={selectedService.name}
                onPlay={() => {
                  setVisibleDowngradeNotice(null)
                  updatePlayback({ source: 'live' })
                  setPlayingKey(selectedKey ?? null)
                }}
              />
            )}
            <div>
              <div className="flex items-center gap-2">
                <p className="font-medium">{selectedService.name}</p>
                {/* チャンネル種別（GR/BS/CS）は選択のコストを判断する手がかり
                    （issue #234 の含むもの 1）。「チューナーが空いている」等の
                    保証はしない中立の事実表示 --- mirakc には Rokuban から見えない
                    消費者がいる（docs/data.md §6.5 と同じ下界主義。CLAUDE.md「罠」）。
                    文字色は text-foreground（bg-muted 小バッジの合成後コントラスト
                    対策。docs/frontend/design.md「コントラストは毎回測る」）。 */}
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground">
                  {channelTypeLabel(selectedService.channelType)}
                </span>
                {nowPlaying && <OnAirBadge />}
                {/* 遅延・バッファの計器（issue #476）は再生操作バーの LIVE 表示の
                    隣に置く。選択中の番組予定と視聴計器を分け、診断値を観測可能な
                    現在の番組情報として読ませない。 */}
              </div>
              {/* 自動で下げたことの通知（issue #871）は動画上に数秒だけ出し、
                  選択済みプロファイルには設定メニュー内で「自動で下げた」と残す。
                  **原因を断定しない**（「回線が細い」とは書かない。測っていない）し、
                  帯域の推定値も出さない。この出来事の通知だけ aria-live を持たせる。 */}
              {nowPlaying ? (
                <div className="mt-2">
                  <p className="text-xl font-semibold">{nowPlaying.name}</p>
                  <p className="text-sm text-muted-foreground">
                    <span className="mr-1">予定:</span>
                    <span>{formatTimeRange(formatTime(nowPlaying.startAt), formatTime(nowPlaying.endAt))}</span>
                    {selectedProgramRemaining !== null && (
                      <span> · 残り {selectedProgramRemaining} 分</span>
                    )}
                    {nowPlayingOverrun && <span data-testid="live-schedule-overrun"> · 予定終了時刻を超過</span>}
                  </p>
                </div>
              ) : !nowPlayingQuery.isPending ? (
                <p className="text-sm text-muted-foreground">いま放送中の番組の情報はありません</p>
              ) : null}
              <Link
                to="/programs"
                search={{
                  service: [selectedService.id],
                }}
                className="mt-1 inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-sm text-primary underline-offset-2 hover:underline"
              >
                この局の番組表
              </Link>
              {nextProgram && (
                <p data-testid="live-next-program" className="mt-1 text-sm text-muted-foreground">
                  次 {formatTime(nextProgram.startAt)} {nextProgram.name}
                </p>
              )}
              {/* 録画予約による中断予測（issue #235 M7-2）。選択状態（値札）・
                  視聴中のどちらの画面でもこの情報欄は共通なので、1 箇所に置くだけで
                  両方の受け入れ条件（値札 / 視聴中画面への表示）を満たす。 */}
              <LiveInterruptionWarning reservation={interruptingReservation} />
            </div>
          </div>

          <nav aria-label="チャンネル一覧" className="w-full min-w-0 lg:min-w-[18rem] lg:flex-1">
            {/* チューナーそのものの状態を見る場所が UI に無く、故障
                （tuner_sync.is_fault）は容量判定の下界主義（docs/data/capacity.md
                §6.5）から外れて「警告が無い = 大丈夫」と誤読されうるため、
                チャンネル一覧の脇にこの 1 行を出す（issue #474 判定 (b)。
                docs/operations/monitoring.md §監視）。 */}
            <div className="mb-2 px-1">
              <TunerStatus />
            </div>
            <ul className="flex flex-col gap-3">
              {groups.map((group) => (
                <li key={group.channelType}>
                  <p className="px-1 pb-1 text-xs font-medium text-muted-foreground">
                    {channelTypeLabel(group.channelType)}
                  </p>
                  <ul className="grid grid-cols-1 gap-1 lg:grid-cols-[repeat(auto-fill,minmax(12rem,1fr))]">
                    {group.services.map((s) => {
                      const key = siteServiceKey(s.site, s.networkId, s.serviceId)
                      const scheduled = programByService.get(key)
                      const remaining = scheduled ? remainingProgramMinutes(scheduled.endAt, nowMs) : null
                      return (
                      <li key={key}>
                        {/* チャンネルを選ぶこと自体はコスト 0（probe もセッションも
                            起こさない）なので、デバウンスも onClick での介入も無い
                            --- 通常のクリックナビゲーションのまま（issue #234）。
                            `replace` はザッピングでブラウザ履歴が積み上がらない
                            ようにするため。 */}
                        <Link
                          to="/live"
                          search={{
                            service: s.id,
                            site: s.site,
                            profile: explicitProfile,
                            audio: routeSearch.audio,
                          }}
                          replace
                          // ハイライト・aria-current の同定も `Service.id`（合成
                          // id）で行う --- SI の `serviceId` 単独では、同じ id を
                          // 持つ別 network のサービスにも付いてしまう（issue #291）。
                          aria-current={
                            siteServiceKey(s.site, s.networkId, s.serviceId) === selectedKey
                              ? 'page'
                              : undefined
                          }
                          className={cn(
                            'flex min-h-13 w-full items-start gap-2 rounded-md px-2 py-2 text-left text-sm transition-colors hover:bg-muted',
                            key === selectedKey && 'bg-muted font-medium',
                          )}
                        >
                          {s.channelType === 'GR' && s.remoteControlKeyId > 0 && (
                            /* 文字色は text-foreground（bg-muted 小バッジの合成後
                               コントラスト対策。docs/frontend/design.md
                               「コントラストは毎回測る」）。 */
                            <span className="shrink-0 rounded bg-muted px-1 text-xs text-foreground">
                              {s.remoteControlKeyId}
                            </span>
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{s.name}</span>
                            {scheduled && (
                              <span className="mt-0.5 block truncate text-xs font-normal text-muted-foreground">
                                {scheduled.recordingId !== undefined && (
                                  <span data-testid={`live-recording-mark-${scheduled.serviceId}`} className="mr-1 text-xs font-medium text-tally">
                                    ● 録画中
                                  </span>
                                )}
                                <span aria-label={`番組表の予定: ${scheduled.name}`}>{scheduled.name}</span>
                              </span>
                            )}
                            {remaining !== null && (
                              <span className="block text-xs font-normal text-muted-foreground">残り {remaining} 分</span>
                            )}
                          </span>
                        </Link>
                      </li>
                      )
                    })}
                  </ul>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      )}
    </>
  )
}

/**
 * LiveSelectionPreview は「選択」段階の表示（issue #234 M7-1）。
 *
 * `LivePlayer` と同じ寸法（`aspect-video` の黒地）にして、再生ボタンを押した
 * 瞬間のレイアウトシフトを避ける。probe もセッションもここでは起こさない ---
 * プレビュー面全体を単一のボタンにし、中央の再生表示は affordance として残す。
 * 「再生」ボタンを押した後に呼び出し側が `LivePlayer` をマウントするまで、
 * ネットワーク要求は一切発生しない（チャンネル切り替えの中間コミットも含む。
 * `playingKey` の判定をレンダー中に落とす必要があった理由も同じ ---
 * `LivePage` のコメント参照）。`pages/live.test.tsx`「再生中に別チャンネルへ
 * 切り替えると選択状態に戻る（同意はチャンネルごとに必要）」の
 * `playlistFetchCallCount()` の assertion と `web/e2e/live.mjs` ⓪' で実測済み。
 */
function LiveSelectionPreview({
  serviceName,
  onPlay,
}: {
  serviceName: string
  onPlay: () => void
}) {
  return (
    <button
      type="button"
      aria-label={`${serviceName}を再生`}
      onClick={onPlay}
      className="group relative flex aspect-video w-full items-center justify-center rounded border border-transparent bg-black p-0 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className={cn(buttonVariants({ size: 'lg' }), 'group-hover:bg-primary/80')}>
        <Play data-icon="inline-start" />
        再生
      </span>
    </button>
  )
}

/**
 * OnAirBadge は「いま電波に乗っている」ことを示すバッジ（M4-4 のライブ視聴専用）。
 *
 * **走査線の 2 箇所のうちの 1 つ**（ON AIR。docs/frontend/design.md
 * 「走査線は読み込み中・ON AIR の 2 箇所限定」）。タリーレッドの塗り（`tally-scanlines` /
 * `text-tally-foreground`）は録画中バッジと同じ組み合わせをベースにしており、
 * AA を満たすことを確認済み（`e2e/design-appearance.mjs`）。選択中チャンネルに `nowPlaying`
 * （いま放送中の番組）があるときだけ呼び出し側が描画する。
 */
function OnAirBadge() {
  return (
    <span
      title="番組表上の現在予定（放送状態を観測したものではありません）"
      aria-label="番組表上の現在予定"
      className="tally-scanlines shrink-0 rounded px-1.5 py-0.5 text-xs font-medium text-tally-foreground"
    >
      ON AIR
    </span>
  )
}
