import { keepPreviousData } from '@tanstack/react-query'
import { Link, useMatch, useNavigate } from '@tanstack/react-router'
import { X } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { ChannelPicker } from '@/components/channel-picker'
import { DayStrip } from '@/components/day-strip'
import { PageHeader } from '@/components/page'
import type { ProgramListHandle } from '@/components/program-list'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import {
  useListCapacityOverages,
  useListReservations,
  type ProgramSearchMatch,
  type Reservation,
} from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import {
  dayOffsetForMs,
  dayOrigin,
  nextHourBoundary,
} from '@/lib/day-offset'
import { orderServices, type TimeAxis } from '@/lib/epg-grid'
import { domLayoutMeasurable } from '@/lib/list-virtualization'
import { summarizeRuleConditions } from '@/components/rule-condition-summary'
import { composeServiceId } from '@/lib/service-id'
import { countMatchesByLocalDay, toggleSearchGenre } from '@/lib/programs-condition'
import { useReservationActions } from '@/lib/reservation-actions'
import {
  programIdentity,
  siteServiceKey,
  useAllSitesServices,
  type SiteProgram,
  type SiteService,
} from '@/lib/all-sites-services'
import {
  pickerServiceDomain,
  programsDayForOffset,
  programsDayOffset,
  programsSelectableDays as selectableDays,
  type ProgramsPageSearch,
} from '@/lib/programs-search'
import { filterProgramsFromListStart } from '@/lib/program-list'
import {
  defaultGridPxPerHour,
  gridPxPerHourOptions,
  loadProgramsGridPxPerHour,
  saveProgramsGridPxPerHour,
  type GridPxPerHour,
} from '@/lib/programs-grid-scale-storage'
import { lgMediaQuery, useMediaQuery } from '@/lib/use-media-query'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { loadProgramsView, saveProgramsView, type ProgramsView } from '@/lib/programs-view-storage'
import { ProgramsListView } from '@/pages/programs-list-view'
import { useProgramsConditionQuery, useProgramsQueries } from '@/pages/programs-queries'
import { ProgramGridView } from '@/pages/program-grid-view'

/**
 * ProgramsPage は番組表（`/programs`）。
 *
 * ホーム（`/`）の新設（M8-3, issue #242）で `/` を譲り、このページ自身は
 * `/programs` に移設した。裸の `/` はホームになり、旧 `?serviceId=` / `?at=` が
 * 付いた `/` だけ `/programs` へリダイレクトされる（`routes.tsx` の
 * `homeRoute`）。
 *
 * チャンネル絞り込みは URL に持つ。ライブ視聴からの 1 局リンクは既存の
 * `networkId + serviceId`、ピッカーからの複数選択は厳密な `service` 配列を使う。
 *
 * 容量不足バッジ（予約一覧）からは `?view=grid&at=<epoch ms>` 付きで飛べる
 * （issue #233 M6-5、`view` の URL 化は issue #437）。`lg` 以上ではその `view`
 * がそのままグリッドへの切り替えになりその時刻へスクロールし、それ以外
 * （リスト・`lg` 未満）では「その時刻が属する日」への日付ジャンプに留める
 * （下記 `at` 関連の effect 参照）。
 *
 * **番組表からライブへの導線はここには置かない。** 放送中の番組に
 * 「ライブ」ボタンを出す導線は行（`ProgramRow`）の右端の操作列の担当にする
 * （issue #229 / #755）。予約の設定のような実体へのリンクは展開領域に残す。
 * ページ全体に「視聴中チャンネルへ」のような 2 つ目のライブ導線を足すと、
 * どの番組が放送中か分からない状態でも押せてしまい行き先が不定になる
 * （複数チャンネルを絞り込んでいるときにどれへ飛ぶかを決める判断基準が無い）
 * うえ、個々の番組から飛べる導線と役割が重複する。issue #231 の決定。
 */
export function ProgramsPage() {
  // 番組表の窓は正時で変わる。次の正時に共有時計を一度進め、グリッドの現在線とは
  // 同じストアを使う（ページを秒単位で再レンダーさせない）。
  const nowMs = useNow({ wakeAtMs: nextHourBoundary })
  const {
    sites,
    services: serviceList,
    siteServices,
    isPending: servicesPending,
    isError: servicesError,
    refetch: refetchServices,
  } = useAllSitesServices()
  // チャンネル絞り込み・表示形式・ジャンプ先の日付は URL に持つ。
  // 検証（不正値・範囲外の除去・配列の重複除去・昇順ソート）は `routes.tsx` の
  // `validateSearch`（`lib/programs-search.ts` の `parseProgramsSearch`）で済んで
  // いるので、ここでは信頼して使う。
  const { search, manualDayPick } = useMatch({
    from: '/programs',
    select: (match) => ({
      search: match.search,
      manualDayPick: match.context.programsManualDay,
    }),
  })
  const navigate = useNavigate({ from: '/programs' })
  const updateSearch = (
    updater: (prev: ProgramsPageSearch) => ProgramsPageSearch,
    manualDayPick = false,
  ) => {
    // Filter/view の replace は現在の history state を保つ。日付ストリップから
    // 手で選んだ日だけは同じ entry に印を付け、at の初回優先を解除する。
    void navigate({
      to: '/programs',
      search: updater,
      state: manualDayPick
        ? (previous) => ({ ...previous, programsManualDay: true })
        : true,
      replace: true,
    })
  }
  const at = search.at
  const atDayOffset = at === undefined ? undefined : dayOffsetForMs(at, nowMs, selectableDays)
  // 新しい entry では at が day より優先する。日付ストリップで選んだ後は
  // history entry の印が優先度を切り替え、at を残したまま手動日を保つ。
  // offset を直接選ぶので、at が今日で URL 表現の undefined になっても優先順位が崩れない。
  const dayOffset =
    !manualDayPick && atDayOffset !== undefined
      ? atDayOffset
      : programsDayOffset(search.day, nowMs)
  const selectedDay = programsDayForOffset(dayOffset, nowMs)
  // visibleDay は暦日で保存し、現在の day intent に結び付ける。entry が切り替われば
  // 古い観測を使わずジャンプ先を出す。暦日保存なので真夜中の offset 変更にも追従する。
  const daySelectionKey = manualDayPick
    ? `manual:${search.day ?? 'today'}`
    : `route:${search.day ?? 'today'}:${search.at ?? ''}`
  const [visibleDayState, setVisibleDayState] = useState({
    selectionKey: daySelectionKey,
    day: selectedDay,
  })
  const visibleDay =
    visibleDayState.selectionKey === daySelectionKey
      ? programsDayOffset(visibleDayState.day, nowMs)
      : dayOffset
  const setVisibleDay = useCallback(
    (offset: number) => {
      const day = programsDayForOffset(offset, nowMs)
      setVisibleDayState((previous) =>
        previous.selectionKey === daySelectionKey && previous.day === day
          ? previous
          : { selectionKey: daySelectionKey, day },
      )
    },
    [daySelectionKey, nowMs],
  )
  // 表示形式は URL が指定していればそれを優先し、指定が無い素の `/programs` では
  // 端末に保存した前回の選択へ戻る。`storedView` は mount 時に localStorage から
  // 読み、以後は選択のたびに `setStoredView` で自分も更新する ---
  // localStorage だけ更新して state を置き去りにすると、`search` 無しのナビ
  // （`app-shell.tsx` のナビ項目は `{ to: '/programs' }`）で `/programs` へ戻った
  // ときに mount 時点の古い値へ巻き戻る（`programs.test.tsx`
  // 「リストを選んだ後にナビの /programs へ戻っても保存値どおりリストのまま」）。
  const [storedView, setStoredView] = useState<ProgramsView>(() => loadProgramsView() ?? 'list')
  const view: ProgramsView = search.view ?? storedView
  // 短い番組を正確に選ぶための縮尺は、視覚的な高さの下限や重なるヒット領域では
  // なく、時間軸全体の倍率で解決する。URL には持たせず端末ごとの好みとして保存
  // する（共有 URL が同じ時刻の空間表現を別端末で強制しないため）。
  const [gridPxPerHour, setGridPxPerHour] = useState<GridPxPerHour>(
    () => loadProgramsGridPxPerHour() ?? defaultGridPxPerHour,
  )

  // ProgramList への命令的 API（`components/program-list.tsx` の
  // `ProgramListHandle`）。「既にジャンプ先になっている日」を再タップしたときに
  // `scrollToDayOffset` を呼ぶために持つ。詳細は `selectDay` のコメント参照。
  const programListRef = useRef<ProgramListHandle>(null)

  // ジャンプ先を選んだら、ハイライトも即座にジャンプ先へ合わせる。ProgramList が
  // 新しい窓の可視範囲から改めて通知するまでの間、古い日をハイライトし続けない
  // ようにする。
  //
  // 既に `dayOffset` と同じ日をタップした場合は特別扱いする ---
  // `setDayOffset(同じ値)` は React が再レンダーの理由にしないため、クエリも
  // ProgramList への再マウントも起きず、素通しにすると「押しても無反応」に
  // なる（実機で確認した不具合）。ユーザーはスクロールでその日から離れた場所
  // （`visibleDay` が別の日）を見ていることがあるので、再タップは「読み込み
  // 済みならその日の先頭へ戻る」ことを意味する必要がある。読み込み済みかは
  // `ProgramList` 側（`programs` を持っている）でしか判定できないので、
  // `scrollToDayOffset`（ref 経由）に委ねる ---
  // 見つからなければ ProgramList 側が何もしない。
  const selectDay = (offset: number) => {
    const nextSelectedDay = programsDayForOffset(offset, nowMs)
    updateSearch((s) => ({ ...s, day: nextSelectedDay }), true)
    if (offset === dayOffset) {
      setVisibleDay(offset)
      programListRef.current?.scrollToDayOffset(offset)
      return
    }
    setVisibleDay(offset)
  }


  // グリッドは `lg` 以上でのみ出す。モバイルは常にリストのまま
  // （docs/frontend.md「リストを基本のビューにする。グリッドはその上に足す」）。
  // view は画面幅で捨てないので、幅が戻ればグリッドに戻る。
  const wideScreen = useMediaQuery(lgMediaQuery)
  const showGrid = wideScreen && view === 'grid'

  // `at` を URL から消費・削除する方式は採らない（レビュー指摘 nit 4 の素朴な
  // 実装で一度試して実機で退行を確認したため）。`navigate` で `at` を消す
  // effect は非同期に解決し、グリッドが実際に軸を確定してスクロールを適用する
  // より先に `at` が消えてしまうことがあった --- 結果、肝心の初回スクロールが
  // 「今」にしか効かなくなった（e2e `web/e2e/badge-links.mjs` の②が実際に
  // 落ちて発覚した）。代わりに下記 `scrollToMs` を `dayOffset === atDayOffset`
  // で条件付けることで、「at は現在地の日を離れたら自動的に効かなくなる」を
  // URL を書き換えずに実現する --- 「今日」ボタンを押す（`dayOffset` が変わる）
  // だけで scrollToMs は自然に `undefined` に戻り、以後の軸変更は「今」へ
  // スクロールする既定の挙動に戻る。
  //
  // scrollToMs はグリッドの初期スクロール先。**`dayOffset` が `at` の指す日と
  // 一致している間だけ** `at` を渡す --- 一致しなくなった（「今日」ボタンや
  // 日付ストリップで別の日へ移った）後まで古い `at` を渡し続けると、以後の
  // 軸変更のたびに「今」ではなく `at` の位置へ戻ってしまう（実測。上記コメント
  // 参照）。`at` 自体は URL に残ったままだが、実際に効くのは「その日を見ている
  // 間の最初の 1 回」に限られる。
  const scrollToMs = at !== undefined && dayOffset === atDayOffset ? at : undefined

  const allServices = serviceList
  const selectedServiceIds = useMemo(() => new Set(search.service ?? []), [search.service])
  const reservations = useListReservations()

  // 起点はジャンプ先（state）から決める。queryKey に入るので、日付を変えると
  // ページが積み直され、キャッシュ済みのページが古い窓のまま再利用されることもない。
  const originMs = dayOrigin(dayOffset, nowMs).getTime()
  // 上限はどの選択でも共通の「EPG のローリングウィンドウの終端」
  // （8 日先の 0 時）。日付を選んでも 24 時で打ち切らない —— 連続フィードなので、
  // 選んだ日から先もそのまま読み続けられる。
  const limitMs = dayOrigin(selectableDays, nowMs).getTime()
  // 下限は「now を時で切り捨てた時刻」。放送済み番組の閲覧は今回のスコープ外
  // なので、それより前の窓は取りに行かない。`filterProgramsFromListStart` の
  // 「今日は絞り込まない」判定に使う。
  const lowerBoundMs = dayOrigin(0, nowMs).getTime()

  const selectedServiceParam = search.service
  const { listQuery: query, gridQuery, gridWindow } = useProgramsQueries({
    sites,
    originMs,
    limitMs,
    service: selectedServiceParam,
    showGrid,
  })
  const gridEndMs = gridWindow.endMs

  // 番組 windows と同じ owner から condition lens の server query を得る。
  const conditionQuery = useProgramsConditionQuery(search.cond)
  const conditionError = search.cond !== undefined && conditionQuery.isError
  const conditionMatches: ProgramSearchMatch[] | undefined =
    search.cond !== undefined && conditionQuery.isSuccess ? conditionQuery.data : undefined
  const conditionPending =
    search.cond !== undefined && conditionQuery.isFetching && conditionMatches === undefined
  const matchedProgramIds = useMemo(() => {
    if (conditionMatches === undefined) return undefined
    return new Set(
      conditionMatches.map((match) => programIdentity(match.site, match.programId)),
    )
  }, [conditionMatches])
  const selectedGenres = useMemo(() => new Set(search.cond?.genres ?? []), [search.cond])
  const conditionSummaries = useMemo(() => {
    if (search.cond === undefined) return []
    const summaries = summarizeRuleConditions(search.cond)
    return summaries.length > 0 ? summaries : ['条件あり']
  }, [search.cond])
  // サーバーが選択済みのサービスで絞るので、これ以上の適用点は要らない。
  const gridPrograms = useMemo(() => gridQuery.data ?? [], [gridQuery.data])
  const axis = useMemo<TimeAxis>(
    () => ({ startMs: originMs, endMs: gridEndMs, pxPerHour: gridPxPerHour }),
    [originMs, gridEndMs, gridPxPerHour],
  )

  // チューナー不足の区間。グリッドの窓と同じ範囲を訊く（帯は軸の上に描かれるので
  // 軸の外の区間を持っていても使えない）。取得の失敗は帯が出ないだけに留める ---
  // 帯は補助であって番組表の本体ではなく、しかも沈黙は元から「収まる」ことの保証で
  // ないので、失敗を「不足していない」と表示するのと同じ意味にはならない
  // （docs/data.md §6.5）。予約の増減で内容が変わるため、予約の変更でも
  // invalidate する（useReservationActions / lib/events.ts）。
  const overagesQuery = useListCapacityOverages(
    {
      start: new Date(originMs).toISOString(),
      end: new Date(gridEndMs).toISOString(),
    },
    { query: { enabled: showGrid, placeholderData: keepPreviousData } },
  )
  // 一覧 API は全サイトの区間を返す。各帯は同じ site の番組列に重ねるので
  // site を落とさず CapacityBands へ渡す。
  const overages = useMemo(() => unwrap(overagesQuery.data) ?? [], [overagesQuery.data])

  // 窓は開区間なので境界をまたぐ番組が隣接する 2 つの窓に現れる。programId で潰す。
  // サーバーが選択済みのサービスで絞るので、これ以上の適用点は要らない。
  const programs = useMemo(() => {
    const seen = new Map<string, SiteProgram>()
    for (const page of query.data?.pages ?? []) {
      for (const p of page.programs) {
        if (!seen.has(programIdentity(p.site, p.programId))) {
          seen.set(programIdentity(p.site, p.programId), p)
        }
      }
    }
    return [...seen.values()].sort(
      (a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime(),
    )
  }, [query.data])

  // listStartMs は「読み込み済みの最も手前の窓の開始時刻を下限（now を時で
  // 切り捨てた時刻）で clamp したもの」。**`originMs` をそのまま渡すのは誤り**
  // ---
  // `getPreviousPageParam` が無い今、定常状態では `pages[0].startMs` は常に
  // `originMs` と一致するが、日付ジャンプ直後の `placeholderData`
  // （`keepPreviousData`）中は `programs`（`query.data.pages` 由来）がまだ
  // ジャンプ前の日の番組のままなのに `originMs` だけが新しい日へ先に進む。
  // ここで `originMs` を直接使うと、`filterProgramsFromListStart` が
  // 「まだ前の日のままの programs」を「新しい日の originMs」で絞り込むことになり、
  // 前の日の番組が（新しい日の起点よりずっと前に始まっているため）全滅して
  // 一瞬 `EmptyState` 相当の高さ（800px = viewport）まで潰れる回帰を実機の
  // `web/e2e/checks.mjs`（①）で確認した。`query.data` 由来の
  // `pages[0].startMs` を経由すれば、placeholder 中は「まだ前の日を表示している」
  // という事実と足並みが揃う。
  const listStartMs = useMemo(() => {
    const rawFirstStartMs = query.data?.pages[0]?.startMs ?? originMs
    return Math.max(rawFirstStartMs, lowerBoundMs)
  }, [query.data, originMs, lowerBoundMs])

  // API は問い合わせた時間窓に重なる番組を返す（`start_at < window_end AND
  // end_at > window_start`）ため、先頭の窓の開始時刻より前に始まった番組
  // （＝前日からの重なり）がリストの先頭に混ざる。これを見せたままだと
  // 日付ヘッダと「いま見ている日」がどちらも前日を指す（実機で確認済みの
  // 不具合）。`listStartMs` が下限（`lowerBoundMs`）と一致するとき
  // （＝今日を見ている）は例外的に絞り込まない --- 放送中の番組を隠さないため。
  // 判定は `lib/program-list.ts` の純関数。
  const visiblePrograms = useMemo(
    () => filterProgramsFromListStart(programs, listStartMs, lowerBoundMs),
    [programs, listStartMs, lowerBoundMs],
  )
  // リストは同時性を空間に持たないため、API 一致集合が確定したときだけ非一致を
  // 隠す。条件検索の通信中・失敗時は一覧を通常表示のままにして空表示を作らない。
  const conditionFilteredPrograms = useMemo(
    () =>
      matchedProgramIds === undefined
        ? visiblePrograms
        : visiblePrograms.filter((program) =>
            matchedProgramIds.has(programIdentity(program.site, program.programId)),
          ),
    [matchedProgramIds, visiblePrograms],
  )

  // 直近の時間窓が新しい表示行を追加したかを判定する。API は窓の境界に重なる
  // 番組を返すので、最後の窓に値があっても、前の窓との重複だけなら表示行は増えて
  // いない。また、ジャンプ先の窓より前に始まった番組や条件に一致しない番組は
  // 表示しないため、`lastPage.programs.length > 0` だけでは「空窓」を見落とす。
  //
  // 新しい表示行が無い窓に番兵を置くと、空窓の末尾が可視のまま自動読み込みが連鎖
  // する。空窓では利用者が 6 時間ずつ進める導線に切り替える（docs/frontend/scroll.md）。
  const latestWindowIsEmpty = useMemo(() => {
    const pages = query.data?.pages
    const lastPage = pages?.at(-1)
    if (!pages || !lastPage) return false

    const previousIdentities = new Set<string>()
    for (const page of pages.slice(0, -1)) {
      for (const program of page.programs) {
        previousIdentities.add(programIdentity(program.site, program.programId))
      }
    }

    return !lastPage.programs.some((program) => {
      const identity = programIdentity(program.site, program.programId)
      if (previousIdentities.has(identity)) return false
      if (matchedProgramIds !== undefined && !matchedProgramIds.has(identity)) return false
      return filterProgramsFromListStart([program], listStartMs, lowerBoundMs).length > 0
    })
  }, [query.data, listStartMs, lowerBoundMs, matchedProgramIds])

  // 絞り込む前の全サービスから作る。絞った側（filterableServices）から作ると、
  // hasPrograms が false の局の番組が来たとき（例えば選択直後にキャッシュが
  // まだ古い）名前が引けなくなる。
  const serviceById = useMemo(() => {
    const map = new Map<number, SiteService>()
    for (const service of siteServices) {
      if (!map.has(service.id)) map.set(service.id, service)
    }
    return map
  }, [siteServices])
  const siteServiceByKey = useMemo(() => {
    const map = new Map<string, SiteService>()
    for (const service of siteServices) {
      map.set(siteServiceKey(service.site, service.networkId, service.serviceId), service)
    }
    return map
  }, [siteServices])
  // 件数だけは表示範囲（選択中のチャンネル）との交差で数える。一致の判定そのものは
  // 検索 API のままで、グリッド/リストが出す範囲と件数を揃えるためだけに絞る。
  const scopedMatches =
    conditionMatches === undefined || selectedServiceIds.size === 0
      ? conditionMatches
      : conditionMatches.filter((match) =>
          // ?service= は site を含まない軸。サービス一覧の取得状態に依存させない。
          selectedServiceIds.has(composeServiceId(match.networkId, match.serviceId)),
        )
  const dayMatchCounts =
    scopedMatches === undefined
      ? undefined
      : countMatchesByLocalDay(scopedMatches, nowMs, selectableDays)

  // 予約状態は番組とは別クエリで取り、クライアント側で結合する。
  // 予約は頻繁に変わり番組はほとんど変わらないので、キャッシュの寿命を分ける。
  // リストとグリッドはこの同じ Set を見るので、表示形式で予約状態がずれない。
  //
  // 意図（PUT .../intent）は reservations 行を同期的に作らない（issue #29）ので、
  // サーバーの値だけを見ると予約直後の一覧に反映が数秒遅れる。actions.isReserved
  // が楽観的な上書きをこの Set の上に重ねる。
  //
  // 一覧は全サイトの予約を返す（不変条件 1）。番組表の行も site を運ぶので、
  // 予約状態は site:programId で突き合わせる。
  // 番組表は予約以外の閲覧にも使うため、予約一覧の失敗で番組まで隠さない。
  const reservationList = unwrap(reservations.data)
  // `unwrap(...) ?? []` は未取得を「予約 0 件」に変えるので、1 件も持っていない
  // （初回取得中・初回失敗）間だけ未予約行の操作を止め、状態不明のまま
  // `record` intent を送らない。**`reservations.isError` では判定しない** ---
  // TanStack Query v5 は初回成功後の再取得が失敗しても直前の `data` を保持する
  // （SSE の `reservations` トピック + 定期 invalidate + `refetchOnWindowFocus`
  // でこの画面は頻繁に取り直すため、1 回の再取得失敗はよく起きる）。古いが
  // 既知のサーバー値は予約に使ってよく、止めるべきなのは値を 1 件も持っていない
  // 状態だけ。バナー（`isPending`/`isError`）は別に出すので失敗自体は伝わる。
  const reservationStateUnknown = reservationList === undefined
  const serverReservedProgramIds = useMemo(() => {
    const set = new Set<string>()
    for (const r of reservationList ?? []) {
      set.add(programIdentity(r.site, r.programId))
    }
    return set
  }, [reservationList])

  // Undo（取消の打ち消し）がルール由来か手動かで送る intent を変える必要が
  // あるため（`useReservationActions` の `revive` 参照）、site:programId から
  // `reservation.source` を引けるようにしておく。同じ `reservationList` から
  // 作るので、`serverReservedProgramIds` と同じ identity の規則を揃える。
  const reservationSourceByProgramId = useMemo(() => {
    const map = new Map<string, Reservation['source']>()
    for (const r of reservationList ?? []) {
      map.set(programIdentity(r.site, r.programId), r.source)
    }
    return map
  }, [reservationList])

  // 番組が 1 件でもあるサービスだけをチップに出す（issue #17 の S3）。
  // マルチ編成のないサブサービスは番組を持たないので自動的に消える。
  // 判断の材料は `hasPrograms`（EPG プロジェクション全体で 1 件でも番組を
  // 持つか）で、表示中の番組から推測しない。表示中の番組（サーバー側で
  // 絞り込んだ後）から導くと、1 局に絞った瞬間に候補がその 1 局だけになり、
  // 他局へ直接切り替えられなくなる（docs/frontend.md「番組リスト」）。
  const filterableServices = useMemo(
    () => allServices.filter((service) => service.hasPrograms),
    [allServices],
  )

  // URL から入った選択は候補（hasPrograms=true）の外にありうるため、両者の和を
  // ピッカーへ渡す。選択中の id は候補に無くても表示上は残し、
  // 同じ serviceId の別 network を同じ候補へ潰さない。
  const pickerServices = useMemo(
    () => pickerServiceDomain(filterableServices, selectedServiceIds, serviceById),
    [filterableServices, selectedServiceIds, serviceById],
  )

  // グリッドの列。番組を 1 つも持たないサービスは列にしない（空の列が数十本
  // 並ぶと、隣り合う番組の同時性が読み取れなくなる）。並び順は全順序なので
  // 再描画で列が入れ替わらない。
  const gridServices = useMemo(() => {
    const withPrograms = new Set(
      gridPrograms.map((program) => siteServiceKey(program.site, program.networkId, program.serviceId)),
    )
    return orderServices(
      siteServices.filter((service) =>
        withPrograms.has(siteServiceKey(service.site, service.networkId, service.serviceId)),
      ),
    )
  }, [gridPrograms, siteServices])

  const actions = useReservationActions(
    serverReservedProgramIds,
    reservationSourceByProgramId,
    reservationStateUnknown,
    reservationList,
  )

  // 日付ジャンプ（DayStrip・容量バッジ）で originMs が変わったら、リスト表示では
  // スクロールを先頭へ戻して選んだ日の先頭行に着地させる。上の
  // `placeholderData` で前のリストを残すようにしたぶん、以前スケルトン差し替えの
  // 副作用（文書高さがビューポートまで潰れ scrollY がクランプされる）で起きていた
  // 「先頭へ戻る」が起きなくなるので、ここで明示的に行う（さもないと前の日の
  // scrollY を引き継いだまま新しい日のリストの途中に着地する）。初回マウントでは
  // 動かさない（既に先頭）。グリッド表示はスクロール位置を `scrollToMs` が別に
  // 決めるので除外する。計測できない環境（jsdom）では仮想化そのものを
  // バイパスしているので何もしない（`components/program-list.tsx`）。
  //
  // `window.scrollTo` は `window.scrollY` を同期更新するが、`virtualizer` が
  // 可視範囲に使う内部スクロール位置はブラウザが発火する 'scroll' イベント
  // （`window.scrollTo` に対して非同期。早くても次のフレーム）を受けてはじめて
  // 更新される。直後に 'scroll' を同期発火させることで、イベントリスナー
  // （`virtualizer` が登録している）をその場で呼び、ペイント前に `virtualizer`
  // を y=0 へ追いつかせる。
  const previousOriginMsRef = useRef(originMs)
  useLayoutEffect(() => {
    if (previousOriginMsRef.current === originMs) return
    previousOriginMsRef.current = originMs
    if (showGrid || !domLayoutMeasurable()) return
    window.scrollTo(0, 0)
    window.dispatchEvent(new Event('scroll'))
  }, [originMs, showGrid])

  return (
    <>
      <PageHeader
        title="番組"
        actions={
          <>
            {/* チャンネル絞り込みはグリッド表示中も出したままにする。選択は
                グリッドの列にも効くので、隠すと解除手段のない 1 列グリッドに
                なる（docs/frontend.md「番組リスト」）。 */}
            <ChannelPicker
              services={pickerServices}
              selected={selectedServiceIds}
              onChange={(next) => {
                // 昇順に正準化する（`Set` の反復順は選び方の履歴に依存し、
                // 順序が揺れると同じ選択でも queryKey / URL が変わる）。
                const ids = [...next].sort((a, b) => a - b)
                updateSearch((s) => ({ ...s, service: ids.length > 0 ? ids : undefined }))
              }}
            />
            {/* 表示形式の切り替えは `lg` 以上でのみ出す。CSS で隠すのではなく
                出さないのは、モバイルに存在しない選択肢を読み上げさせないため */}
            {wideScreen && (
              <>
                <ViewChips
                  view={view}
                  onSelect={(next) => {
                    saveProgramsView(next)
                    setStoredView(next)
                    updateSearch((s) => ({ ...s, view: next }))
                  }}
                />
                {view === 'grid' && (
                  <GridScaleChips
                    pxPerHour={gridPxPerHour}
                    onSelect={(next) => {
                      saveProgramsGridPxPerHour(next)
                      setGridPxPerHour(next)
                    }}
                  />
                )}
              </>
            )}
          </>
        }
      >
        {/* current はグリッド表示中はジャンプ先（dayOffset）をそのまま渡す
            （グリッドは軸が 24 時間固定で、スクロールで日をまたがないため）。
            リスト表示中はスクロール位置から導出した「いま見ている日」
            （visibleDay）を渡す。 */}
        <DayStrip
          current={showGrid ? dayOffset : visibleDay}
          days={selectableDays}
          onSelect={selectDay}
          now={nowMs}
          matchCounts={dayMatchCounts}
        />

        {search.cond !== undefined && (
          <div
            data-testid="condition-lens"
            className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2 text-xs"
          >
            <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted px-2 py-1">
              <span className="min-w-0">条件: {conditionSummaries.join(' · ')}</span>
              <button
                type="button"
                aria-label="条件を解除"
                className="rounded-full p-0.5 text-muted-foreground hover:text-foreground"
                onClick={() => updateSearch((s) => ({ ...s, cond: undefined }))}
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            </span>
            <Link
              to="/search"
              search={{ cond: search.cond }}
              className="underline underline-offset-2"
            >
              検索で開く
            </Link>
            {conditionPending ? (
              <span data-testid="condition-lens-status" role="status" className="text-muted-foreground">
                読み込み中
              </span>
            ) : conditionError ? (
              <div
                data-testid="condition-lens-error"
                role="alert"
                className="flex items-center gap-2 text-destructive"
              >
                <span>一致番組の取得に失敗しました</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void conditionQuery.refetch()}
                >
                  再試行
                </Button>
              </div>
            ) : scopedMatches !== undefined ? (
              <span data-testid="condition-lens-status" role="status" className="text-muted-foreground">
                {scopedMatches.length} 件一致
              </span>
            ) : null}
          </div>
        )}

        {/* `PageHeader` の children に置く（`PageHeader` の外ではない）--- グリッドの
            コンテナは `--page-header-height` を高さ予算に使うので、外に置くと
            バナーの高さぶん文書がその予算からはみ出し、100dvh で組んだ画面なのに
            ページ全体がスクロールする（`e2e/run.mjs programs-reservation-error` の判定 A。
            外に出すと 1440x900 で 949px / 900px、中に入れると 900px / 900px）。
            副作用として理由表示が sticky になり、スクロールしても「なぜ押せないか」
            が画面に残る。
            そのぶん**他ページの `ErrorState`（`py-12` + ボタン）は使わない** ---
            sticky なので失敗中はヘッダが占める高さがそのまま代償になる
            （390x844 の実測: 平常 121px / この 1 行の帯 170px / `ErrorState`
            なら 281px。同判定の測定 D）。色と枠は `CircuitBreakerBanner` と
            同じ語彙（居座る失敗の帯）に揃える。 */}
        {reservations.isPending && (
          <p role="status" className="px-4 py-2 text-xs text-muted-foreground">
            予約状態を確認中…
          </p>
        )}
        {reservations.isError && (
          <div
            role="alert"
            className="flex items-center gap-3 border-t border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            <p className="min-w-0 flex-1">予約状態の取得に失敗しました</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void reservations.refetch()}
            >
              再試行
            </Button>
          </div>
        )}
      </PageHeader>

      {showGrid ? (
        <ProgramGridView
          axis={axis}
          nowSnapshot={nowMs}
          preserveTimeOnAxisAdvance={dayOffset === 0}
          programs={gridPrograms}
          services={gridServices}
          serviceById={siteServiceByKey}
          overages={overages}
          actions={actions}
          scrollToMs={scrollToMs}
          showSite={sites.length > 1}
          selectedGenres={selectedGenres}
          onToggleGenre={(genre) => {
            updateSearch((s) => ({ ...s, cond: toggleSearchGenre(s.cond, genre) }))
          }}
          matchedProgramIds={matchedProgramIds}
          // グリッドではサービスが列そのもの（構造）なので、リストと違って
          // サービスの取得失敗を「名前が出ないだけ」に落とせない。列が 0 本の
          // グリッドは「番組がない」と見分けがつかないので、取得状態を合わせる
          isPending={gridQuery.isPending || servicesPending}
          isError={gridQuery.isError || servicesError}
          onRetry={() => {
            void gridQuery.refetch()
            void refetchServices()
          }}
        />
      ) : (
        <ProgramsListView
          query={query}
          servicesPending={servicesPending}
          servicesError={servicesError}
          onRetry={() => {
            void query.refetch()
            void refetchServices()
          }}
          programs={conditionFilteredPrograms}
          serviceById={siteServiceByKey}
          showSite={sites.length > 1}
          actions={actions}
          listRef={programListRef}
          latestWindowIsEmpty={latestWindowIsEmpty}
          conditionsAreActive={search.cond !== undefined}
          hasConditionMatches={matchedProgramIds !== undefined}
          now={nowMs}
          onVisibleDayChange={setVisibleDay}
        />
      )}
    </>
  )
}

function ViewChips({
  view,
  onSelect,
}: {
  view: ProgramsView
  onSelect: (view: ProgramsView) => void
}) {
  return (
    <div className="px-4 pb-3">
      <div
        role="group"
        aria-label="表示形式"
        data-testid="programs-view-toggle"
        className="inline-flex items-center rounded-md border border-border p-0.5"
      >
        {(['list', 'grid'] as const).map((value) => {
          const active = view === value
          return (
            <button
              key={value}
              type="button"
              aria-pressed={active}
              onClick={() => onSelect(value)}
              className={cn(
                'inline-flex min-h-6 min-w-6 items-center rounded border border-transparent px-2 py-1 text-xs whitespace-nowrap transition-[color,background-color] outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11',
                active
                  ? 'bg-muted font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              {value === 'list' ? 'リスト' : '番組表'}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function GridScaleChips({
  pxPerHour,
  onSelect,
}: {
  pxPerHour: GridPxPerHour
  onSelect: (pxPerHour: GridPxPerHour) => void
}) {
  return (
    <div role="group" aria-label="時間軸の縮尺" className="flex gap-2 px-4 pb-3">
      {gridPxPerHourOptions.map((option) => (
        <Chip key={option} active={pxPerHour === option} onClick={() => onSelect(option)}>
          {option} px/時
        </Chip>
      ))}
    </div>
  )
}
