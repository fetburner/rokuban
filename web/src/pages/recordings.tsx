import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useSearch as useRouteSearch, useNavigate } from '@tanstack/react-router'
import { LayoutGrid, Trash2 } from 'lucide-react'
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { flushSync } from 'react-dom'
import {
  deleteRecording as deleteRecordingRequest,
  getListRecordingsQueryKey,
  ListRecordingsEncodeState,
  listRecordings,
  purgeRecording as purgeRecordingRequest,
  restoreRecording as restoreRecordingRequest,
  useGetEncodeQueue,
  useListSites,
} from '@/api/generated'
import { apiErrorMessage, unwrap } from '@/api/unwrap'
import { RecordingFilters, RecordingOrderSelect } from '@/components/recording-filters'
import { RecordingRow, type RecordingRowView } from '@/components/recording-row'
import { RecordingSeriesToggle } from '@/components/recording-series-toggle'
import { StorageBalance } from '@/components/storage-balance'
import { EmptyState, ErrorState, ListSkeleton, PageContent, PageHeader } from '@/components/page'
import { useToast } from '@/components/toaster'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { shouldAutoLoadNextPage, shouldShowLoadMoreButton } from '@/lib/auto-load'
import { recordingTimelineQueryKeyPrefix, recordingsQueryKeyPrefix } from '@/lib/events'
import { isFirstRequestPending } from '@/lib/first-request'
import { hasLiveIngestProgress, ingestRefetchIntervalMs } from '@/lib/ingest'
import { domLayoutMeasurable } from '@/lib/list-virtualization'
import {
  buildListRecordingsParams,
  clearRecordingsFilters,
  hasAnyRecordingsCondition,
  shouldShowRecordingSite,
  type RecordingsPageSearch,
} from '@/lib/recording-search'
import { loadRecordingView, saveRecordingView } from '@/lib/recording-view'
import { cn } from '@/lib/utils'
import { useSearchShortcut } from '@/lib/use-search-shortcut'

/** pageSize は 1 回のフェッチで取る件数（API の既定と同じ）。 */
const pageSize = 50

// 初回要求中に帯を空にしない目印。empty:hidden で帯を消させず、帯の min-h を効かせる。
// 操作や読み上げの対象を作らず、横幅も取らない。
const managementPending = <span hidden data-recordings-management-pending />

type RecordingsPageParam = { before?: string; beforeId?: number }

type BulkFailure = { id: number; error: unknown }

/** runBulk は既存の 1 件 API を全 ID へ並列送信し、部分成功を分けて返す。 */
async function runBulk(
  ids: number[],
  op: (id: number) => Promise<unknown>,
): Promise<{ ok: number[]; failed: BulkFailure[] }> {
  type BulkResult = { id: number; ok: true } | { id: number; ok: false; error: unknown }
  const settled = await Promise.all(ids.map(async (id): Promise<BulkResult> => {
    try {
      await op(id)
      return { id, ok: true }
    } catch (error) {
      return { id, ok: false, error }
    }
  }))
  const ok: number[] = []
  const failed: BulkFailure[] = []
  for (const result of settled) {
    if (result.ok) ok.push(result.id)
    else failed.push({ id: result.id, error: result.error })
  }
  return { ok, failed }
}

function bulkFailureMessage(label: string, failed: BulkFailure[]): string {
  const details = [
    ...new Set(failed.map(({ error }) => apiErrorMessage(error)).filter((detail) => detail !== undefined)),
  ]
  return details.length > 0 ? `${label}: ${details.join(' / ')}` : label
}

/** 録画一覧ページ。表示形式以外の状態は URL とサーバーを正とする。 */
export function RecordingsPage() {
  useSearchShortcut('input[aria-label="番組名・説明で検索"]')

  // 検索条件・表示タブはどちらも URL に載せる（リロード・共有・戻るで同じ結果に
  // なる。docs/frontend.md「録画検索は /recordings に同居する」/「ごみ箱タブと
  // 検索条件は直交させる」）。タブは条件と直交する別の軸なので `tab` として
  // 別に持ち、既定のライブラリは URL に書かない（履歴を汚さない・共有 URL を短く）。
  const search = useRouteSearch({ from: '/recordings' })
  const navigate = useNavigate({ from: '/recordings' })
  const trash = search.tab === 'trash'

  const sitesQuery = useListSites()
  const registeredSites = useMemo(() => unwrap(sitesQuery.data) ?? [], [sitesQuery.data])
  const encodeQueueQuery = useGetEncodeQueue()
  const encodeQueue = unwrap(encodeQueueQuery.data)
  const encodeQueueFirstRequest = isFirstRequestPending(encodeQueueQuery)
  const updateSearch = (updater: (prev: RecordingsPageSearch) => RecordingsPageSearch) => {
    // debounce（キーワード）・チップの個別解除のどちらも history を汚さないよう
    // 常に replace で書く（docs/frontend.md「debounce と URL 同期で履歴を汚さない」）。
    void navigate({
      to: '/recordings',
      search: updater,
      replace: true,
    })
  }

  const listParams = useMemo(
    () => ({ ...buildListRecordingsParams(search, trash), limit: pageSize }),
    [search, trash],
  )
  const hasConditions = hasAnyRecordingsCondition(search)

  const query = useInfiniteQuery({
    // getListRecordingsQueryKey は先頭要素が recordingsQueryKeyPrefix になる
    // キーを返すので、RecordingActions の invalidateQueries({ queryKey:
    // [recordingsQueryKeyPrefix] })（前方一致）がここにも効く。カーソル
    // （before/beforeId）はキーに含めない ---
    // 同じ絞り込みの中でページを積んでいくのが useInfiniteQuery の前提であり、
    // カーソルをキーに入れるとページごとに別クエリになってしまう。
    queryKey: getListRecordingsQueryKey(listParams),
    queryFn: ({ pageParam }: { pageParam: RecordingsPageParam }) =>
      listRecordings({ ...listParams, ...pageParam }),
    initialPageParam: {} as RecordingsPageParam,
    // **進捗の数字が動いている録画が読み込み済みのページにある間だけ**定期
    // 再取得する（issue #212）。SSE はヒントで真実ではない（不変条件 5）ので、
    // 進捗は REST の再取得で収束させる。止まったら止める --- 一覧は無限リストで、
    // 常時ポーリングすると積んだページ全部を取り直す。止めた後の収束は
    // lib/events.ts の 60 秒 invalidate が担う（hasLiveIngestProgress 参照）。
    // **録画中は ingest が録画開始から追従するので、この 5 秒周期が録画時間の
    // 間ずっと続く**（issue #425）。「止まったら止める」は停滞・完了後の収束
    // であって、録画中を短周期の対象から外すものではない。
    refetchInterval: (q) => {
      const now = Date.now()
      const live = (q.state.data?.pages ?? []).some((page) =>
        (unwrap(page) ?? []).some((r) => hasLiveIngestProgress(r, now)),
      )
      return live ? ingestRefetchIntervalMs : false
    },
    getNextPageParam: (lastPage) => {
      const data = unwrap(lastPage) ?? []
      if (data.length < pageSize) return undefined
      const last = data.at(-1)
      if (!last) return undefined
      return { before: last.startAt, beforeId: last.id }
    },
  })
  const recordings = useMemo(
    () => query.data?.pages.flatMap((page) => unwrap(page) ?? []) ?? [],
    [query.data],
  )
  const showSite = useMemo(
    () => shouldShowRecordingSite(registeredSites, recordings.map((recording) => recording.site)),
    [registeredSites, recordings],
  )
  const queryClient = useQueryClient()
  const toast = useToast()
  const [view, setView] = useState<RecordingRowView>(loadRecordingView)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [activeRecordingId, setActiveRecordingId] = useState<number | null>(null)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false)
  const selectionAnchorIdRef = useRef<number | null>(null)
  // Shift の範囲を入れる前の選択（base）と、範囲を入れた結果（produced）。selected が produced の
  // ままなら同じ範囲の続きなので base から作り直して縮められる。クリック・Space・Cmd+A などで
  // selected が変わっていれば、その時点の選択を新しい base にする（Finder と同じく範囲外の行は残る）。
  const shiftRangeRef = useRef<{ base: Set<number>; produced: Set<number> } | null>(null)
  const listboxRef = useRef<HTMLUListElement>(null)
  const selectionToolbarRef = useRef<HTMLDivElement>(null)
  const selectionButtonRef = useRef<HTMLButtonElement>(null)
  const restoreSelectionButtonFocusRef = useRef(false)
  const selectedIds = [...selected]
  const allLoadedSelected = recordings.length > 0 && recordings.every((r) => selected.has(r.id))
  const toggleView = () => {
    const next: RecordingRowView = view === 'card' ? 'list' : 'card'
    setView(next)
    saveRecordingView(next)
  }
  const toggleSelected = (id: number) => {
    selectionAnchorIdRef.current = id
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const extendSelectionTo = (anchorId: number, targetId: number) => {
    const anchorIndex = recordings.findIndex(({ id }) => id === anchorId)
    const targetIndex = recordings.findIndex(({ id }) => id === targetId)
    if (anchorIndex < 0 || targetIndex < 0) return
    const start = Math.min(anchorIndex, targetIndex)
    const end = Math.max(anchorIndex, targetIndex)
    const range = shiftRangeRef.current
    const base = range?.produced === selected ? range.base : selected
    const next = new Set(base)
    recordings.slice(start, end + 1).forEach(({ id }) => next.add(id))
    shiftRangeRef.current = { base, produced: next }
    setSelected(next)
  }
  const beginSelection = () => {
    const header = selectionButtonRef.current?.closest('header')
    // 行は選択モードに入った後のレイアウトで選ぶ。checkbox でカードが伸びて下へ押し出され、
    // 下側に固定選択バー（下部ナビの上に載る）が出るので、入る前の位置では隠れる行を選ぶ。
    flushSync(() => setSelecting(true))
    // sticky ヘッダーの下端から選択バーの上端までに収まる最初の行から始める。先頭行にすると、
    // 下の方で入ったとき画面外の行にフォーカスが乗り、最初の ↓ で先頭へ飛び、Space で
    // 見えない行を選ぶ。
    const top = header?.getBoundingClientRect().bottom ?? 0
    const bottom = selectionToolbarRef.current?.getBoundingClientRect().top ?? window.innerHeight
    const rows = [...(listboxRef.current?.children ?? [])]
    let index = rows.findIndex((row) => {
      const box = row.getBoundingClientRect()
      return box.top >= top - 1 && box.bottom <= bottom + 1
    })
    if (index < 0) {
      // 収まる行が無い（横向きの低い画面ではカードが領域より高い）: 領域との重なりが最も
      // 大きい行。重なりが無ければ（一覧を越えた位置・領域が潰れた画面）負の値で最も近い行になる。
      // スクロールせず、見えている部分にフォーカスを置く。
      const shown = rows.map((row) => {
        const box = row.getBoundingClientRect()
        return Math.min(box.bottom, bottom) - Math.max(box.top, top)
      })
      index = shown.indexOf(Math.max(...shown))
    }
    rows[index]?.querySelector<HTMLElement>('[data-recording-option]')?.focus({ preventScroll: true })
    const startId = recordings[index]?.id ?? null
    selectionAnchorIdRef.current = startId
    setActiveRecordingId(startId)
  }
  const handleOptionClick = (id: number, shiftKey: boolean) => {
    setActiveRecordingId(id)
    if (shiftKey) {
      const anchorId = selectionAnchorIdRef.current ?? id
      selectionAnchorIdRef.current = anchorId
      extendSelectionTo(anchorId, id)
      return
    }
    toggleSelected(id)
  }
  const handleOptionKeyDown = (id: number, event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault()
      toggleSelected(id)
      return
    }
    // Tab は横取りしない。行の中に Tab で止まる要素は無いので、DOM 順で一覧の次
    // （自動読み込み失敗時の「さらに読み込む」、無ければ固定バー）へ進む。
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return

    event.preventDefault()
    const currentIndex = recordings.findIndex((recording) => recording.id === id)
    if (currentIndex < 0 || recordings.length === 0) return
    const nextIndex = Math.min(
      Math.max(currentIndex + (event.key === 'ArrowDown' ? 1 : -1), 0),
      recordings.length - 1,
    )
    const nextRecording = recordings[nextIndex]
    if (!nextRecording) return
    const nextId = nextRecording.id
    setActiveRecordingId(nextId)
    if (event.shiftKey) {
      const anchorId = selectionAnchorIdRef.current ?? id
      selectionAnchorIdRef.current = anchorId
      extendSelectionTo(anchorId, nextId)
    }
  }
  // ホームの時間軸は別のキャッシュなので、一括のごみ箱・復元・完全削除のあとは一緒に捨てる。
  const invalidateRecordings = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: [recordingsQueryKeyPrefix] }),
      queryClient.invalidateQueries({ queryKey: [recordingTimelineQueryKeyPrefix] }),
    ])
  const reportBulkFailures = (label: string, failed: BulkFailure[]) => {
    if (failed.length === 0) return
    toast({ message: bulkFailureMessage(label, failed), kind: 'error' })
  }
  const restoreIds = async (ids: number[]) => {
    const result = await runBulk(ids, (id) => restoreRecordingRequest(id))
    await invalidateRecordings()
    return result
  }
  const finishSelection = (failed: BulkFailure[]) => {
    setSelected(new Set(failed.map(({ id }) => id)))
    if (failed.length === 0) setSelecting(false)
  }
  const moveSelectedToTrash = async () => {
    setBulkBusy(true)
    try {
      const result = await runBulk(selectedIds, (id) => deleteRecordingRequest(id))
      await invalidateRecordings()
      finishSelection(result.failed)
      if (result.ok.length > 0) {
        const undoIds = result.ok
        toast({
          message: `${undoIds.length} 件をごみ箱へ移動`,
          actions: [
            {
              label: '元に戻す',
              onClick: () => {
                void restoreIds(undoIds).then((undo) =>
                  reportBulkFailures(
                    `${undo.failed.length} 件を元に戻せませんでした`,
                    undo.failed,
                  ),
                )
              },
            },
          ],
        })
      }
      reportBulkFailures(
        `${result.failed.length} 件をごみ箱へ移動できませんでした`,
        result.failed,
      )
    } finally {
      setBulkBusy(false)
    }
  }
  const restoreSelected = async () => {
    setBulkBusy(true)
    try {
      const result = await restoreIds(selectedIds)
      finishSelection(result.failed)
      reportBulkFailures(`${result.failed.length} 件を復元できませんでした`, result.failed)
    } finally {
      setBulkBusy(false)
    }
  }
  const purgeSelected = async () => {
    setBulkBusy(true)
    try {
      const result = await runBulk(selectedIds, (id) => purgeRecordingRequest(id))
      await invalidateRecordings()
      finishSelection(result.failed)
      if (result.ok.length > 0) toast({ message: `${result.ok.length} 件の完全削除を予約しました` })
      reportBulkFailures(
        `${result.failed.length} 件の完全削除を予約できませんでした`,
        result.failed,
      )
    } finally {
      setBulkBusy(false)
    }
  }
  const cancelSelection = () => {
    restoreSelectionButtonFocusRef.current = true
    setSelecting(false)
    setSelected(new Set())
    setActiveRecordingId(null)
    selectionAnchorIdRef.current = null
    setPurgeConfirmOpen(false)
  }

  useLayoutEffect(() => {
    if (selecting && activeRecordingId !== null) {
      listboxRef.current
        ?.querySelector<HTMLElement>(`[data-recording-option="${activeRecordingId}"]`)
        ?.focus()
      return
    }
    if (!selecting && restoreSelectionButtonFocusRef.current) {
      restoreSelectionButtonFocusRef.current = false
      selectionButtonRef.current?.focus()
    }
  }, [activeRecordingId, selecting])

  useEffect(() => {
    if (!selecting) return
    const onSelectionKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[role="alertdialog"]')) return
      if (event.key === 'Escape') {
        event.preventDefault()
        cancelSelection()
        return
      }
      if (
        (!event.metaKey && !event.ctrlKey) ||
        event.key.toLowerCase() !== 'a' ||
        target?.closest('input, textarea, select, [contenteditable="true"]')
      ) {
        return
      }
      event.preventDefault()
      setSelected(
        event.shiftKey ? new Set() : new Set(recordings.map(({ id }) => id)),
      )
    }
    document.addEventListener('keydown', onSelectionKeyDown)
    return () => document.removeEventListener('keydown', onSelectionKeyDown)
  }, [recordings, selecting])

  // autoLoadFailed: 直近の自動読み込みが失敗したか。番兵が可視のままでも自動
  // では再試行しない（さもないと失敗したまま無限にリクエストを投げ続ける）。
  // このページではエラー文言は持たない --- 失敗すると `query.isError` が立ち、
  // 一覧ごと外側の `<ErrorState>` に差し替わるため、番兵の傍にインラインで
  // 出す余地が無い（pages/programs.tsx は同じブロックが三項の外側にあるので
  // そちらには文言がある）。
  const autoLoadFailed = query.isFetchNextPageError
  const paramsKey = JSON.stringify(listParams)
  useEffect(() => {
    // URL の検索条件変更に合わせて選択状態を無効化する外部入力同期。
    // oxlint-disable-next-line react/set-state-in-effect -- URL 条件変更で一覧選択をリセットする
    setSelecting(false)
    setSelected(new Set())
    setActiveRecordingId(null)
    selectionAnchorIdRef.current = null
    setPurgeConfirmOpen(false)
  }, [paramsKey])
  const autoLoadStateRef = useRef({
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    autoLoadFailed,
    fetchNextPage: query.fetchNextPage,
  })
  useEffect(() => {
    autoLoadStateRef.current = {
      hasNextPage: query.hasNextPage,
      isFetchingNextPage: query.isFetchingNextPage,
      autoLoadFailed,
      fetchNextPage: query.fetchNextPage,
    }
  })
  const sentinelRef = useRef<HTMLDivElement>(null)
  const sentinelMounted = !query.isPending && recordings.length > 0

  useEffect(() => {
    if (!sentinelMounted) return
    // 計測できない環境（jsdom 等）では番兵が常時可視と判定されるおそれがあるので
    // IntersectionObserver 自体を作らない。この環境ではボタンだけが受け皿になる
    // （lib/list-virtualization.ts の domLayoutMeasurable）。
    if (!domLayoutMeasurable()) return
    const node = sentinelRef.current
    if (!node) return
    const observer = new IntersectionObserver((entries) => {
      const isIntersecting = entries.some((entry) => entry.isIntersecting)
      const state = autoLoadStateRef.current
      if (
        shouldAutoLoadNextPage({
          isIntersecting,
          autoLoadAvailable: true,
          autoLoadFailed: state.autoLoadFailed,
          hasNextPage: state.hasNextPage,
          isFetchingNextPage: state.isFetchingNextPage,
        })
      ) {
        void state.fetchNextPage()
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [sentinelMounted])
  const showLoadMoreButton = shouldShowLoadMoreButton({
    hasNextPage: query.hasNextPage,
    autoLoadAvailable: domLayoutMeasurable(),
    autoLoadFailed,
  })
  return (
    <>
      <PageHeader
        title="録画"
        actions={
          // カード表示のトグル自体は 0 件でも出す --- 出さないと、ごみ箱や
          // 絞り込みで 0 件になったタブではリスト表示に戻す手段が無くなる
          // （カード表示のまま次にヒットする画面までトグルへ到達できない）。
          <div className="flex items-center gap-2">
            <RecordingSeriesToggle active="recordings" search={search} />
            {!selecting && (recordings.length > 0 || view === 'card') ? (
            <div className="flex items-center gap-1">
              {/* 状態を持つトグル。読み上げは aria-pressed が担う（ラベルを
                  「リスト表示」に付け替えると、読み上げでは今どちらなのかが
                  分からなくなる）。**見た目の押下状態は variant で出す** ---
                  ghost の文字色は継承した既定の foreground と同じなので、
                  アイコンの className だけを text-foreground に変える旧実装は
                  画素が変わらず目には効かなかった（レビュー指摘）。 */}
              <Button
                type="button"
                variant={view === 'card' ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={view === 'card'}
                aria-label="カード表示"
                onClick={toggleView}
              >
                <LayoutGrid className="size-4" />
              </Button>
              {/* 「選択」は 0 件のときは出さない --- 選ぶものが無い編集モードに
                  入れてしまう。0 件でも出すのはトグルだけ（上のコメント）。 */}
              {recordings.length > 0 && (
                <Button
                  ref={selectionButtonRef}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={beginSelection}
                >
                  選択
                </Button>
              )}
            </div>
            ) : null}
          </div>
        }
      >
        <div role="group" aria-label="録画の表示切替" data-testid="recordings-view-tabs" className="flex gap-3 border-t border-border px-4 pt-1">
          <ViewTab
            active={!trash}
            onClick={() => updateSearch((s) => ({ ...s, tab: undefined }))}
            label="ライブラリ"
          />
          <ViewTab
            active={trash}
            onClick={() => updateSearch((s) => ({ ...s, tab: 'trash' }))}
            label="ごみ箱"
          />
        </div>
        <RecordingFilters search={search} onChange={updateSearch}>
          <RecordingOrderSelect search={search} onChange={updateSearch} />
        </RecordingFilters>
        {trash ? (
          <StorageBalance />
        ) : (
          // 帯の min-h は待機列のチップ 1 行（16px の行高・上下余白・境界、または
          // 44px のタップ領域）に、帯自体の上下余白と上の境界を足した高さにする。
          // 初回要求中は子が managementPending だけでもこの高さを取る。どちらも何も
          // 描かないと確定したら子が 0 個になり、empty:hidden で帯ごと消える。この
          // 判定を親で再実装しない（StorageBalance の沈黙条件が増えると親が取り残される）。
          // 高さは e2e/recordings-management-loading.mjs が応答の前後で実測する。判断は
          // docs/frontend/recordings/status.md「待機列と確認待ちは録画一覧に置く」にある。
          <div
            data-testid="recordings-management-summary"
            className={cn(
              'flex flex-wrap items-start gap-x-2 gap-y-1 border-t border-border px-4 py-0 text-xs text-muted-foreground empty:hidden sm:py-1',
              'min-h-[calc(1.5rem+3px)]',
              'sm:min-h-[calc(2.25rem+3px)]',
              'pointer-coarse:min-h-[calc(2.75rem+1px)]',
              'sm:pointer-coarse:min-h-[calc(3.25rem+1px)]',
            )}
          >
            {encodeQueue !== undefined ? (
              <div
                role="group"
                aria-label="エンコード待機列"
                className="flex shrink-0 flex-wrap items-center gap-1 sm:gap-2"
              >
                {/* 3 チップと容量要約を同じ行に保つため、sm 未満は短い表示名と
                    狭い余白を使う。アクセシブル名は表示テキストに従う（WCAG 2.5.3）。
                    e2e/recordings-rule-filter.mjs が storage root のある 360/390px
                    で行高を実測する。 */}
                <span className="hidden lg:inline">エンコード</span>
                <Chip
                  active={search.encodeState === ListRecordingsEncodeState.queued}
                  className="px-2 py-1 sm:px-3 sm:py-1.5"
                  onClick={() =>
                    updateSearch((s) => ({
                      ...s,
                      encodeState:
                        s.encodeState === ListRecordingsEncodeState.queued
                          ? undefined
                          : ListRecordingsEncodeState.queued,
                    }))
                  }
                >
                  待機<span className="hidden sm:inline">中</span> {encodeQueue.queued}件
                </Chip>
                <Chip
                  active={search.encodeState === ListRecordingsEncodeState.running}
                  className="px-2 py-1 sm:px-3 sm:py-1.5"
                  onClick={() =>
                    updateSearch((s) => ({
                      ...s,
                      encodeState:
                        s.encodeState === ListRecordingsEncodeState.running
                          ? undefined
                          : ListRecordingsEncodeState.running,
                    }))
                  }
                >
                  実行<span className="hidden sm:inline">中</span> {encodeQueue.running}件
                </Chip>
                <Chip
                  className="px-2 py-1 sm:px-3 sm:py-1.5"
                  active={search.encodeState === ListRecordingsEncodeState.awaiting_review}
                  onClick={() =>
                    updateSearch((s) => ({
                      ...s,
                      encodeState:
                        s.encodeState === ListRecordingsEncodeState.awaiting_review
                          ? undefined
                          : ListRecordingsEncodeState.awaiting_review,
                    }))
                  }
                >
                  確認待ち {encodeQueue.awaitingReview}件
                </Chip>
              </div>
            ) : encodeQueueFirstRequest ? managementPending : null}
            <StorageBalance compact initialLoadingFallback={managementPending} />
          </div>
        )}
      </PageHeader>

      {/* 固定の選択バーで末尾行を覆わないだけのスクロール余白を、編集モード中だけ
          予約する。モバイルの 2 段折り返しは e2e/recordings-selection.mjs で実測する。 */}
      <PageContent className={selecting ? 'pb-32 md:pb-20' : undefined}>
        {query.isError ? (
        <ErrorState onRetry={() => void query.refetch()}>
          {apiErrorMessage(query.error) ??
            (trash ? 'ごみ箱の取得に失敗しました' : '録画の取得に失敗しました')}
        </ErrorState>
      ) : query.isPending ? (
        <ListSkeleton />
      ) : recordings.length === 0 ? (
        // 「条件に一致しない」と「まだ何も録れていない」は別の事実。同じ文言だと
        // 後者を誤読させる（issue #137 の罠）。
        <EmptyState>
          {hasConditions ? (
            <div className="flex flex-col items-center gap-3">
              <p>条件に一致する録画がありません</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => updateSearch(clearRecordingsFilters)}
              >
                条件をクリア
              </Button>
            </div>
          ) : trash ? (
            'ごみ箱は空です'
          ) : (
            '録画がありません'
          )}
        </EmptyState>
      ) : (
        <>
          <ul
            ref={listboxRef}
            role={selecting ? 'listbox' : undefined}
            aria-multiselectable={selecting || undefined}
            aria-label={selecting ? '録画を選択' : undefined}
            className={
              view === 'card'
                ? 'grid grid-cols-2 lg:grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))] gap-3 p-4'
                : undefined
            }
          >
            {recordings.map((r, index) => (
              <li key={r.id} data-testid={view === 'card' ? 'recording-card' : undefined}>
                <RecordingRow
                  recording={r}
                  trash={trash}
                  showSite={showSite}
                  view={view}
                  eagerThumbnail={index < 6}
                  selecting={selecting}
                  selected={selected.has(r.id)}
                  active={activeRecordingId === r.id}
                  onOptionClick={(shiftKey) => handleOptionClick(r.id, shiftKey)}
                  onOptionKeyDown={(event) => handleOptionKeyDown(r.id, event)}
                  onOptionFocus={() => setActiveRecordingId(r.id)}
                  onToggle={() => toggleSelected(r.id)}
                />
              </li>
            ))}
          </ul>

          {/* 番兵。進行方向の自動読み込み（IntersectionObserver）はこれを見る。
              計測できない環境では観測されず、ボタンだけが受け皿になる。 */}
          <div ref={sentinelRef} aria-hidden className="h-px" />

          {query.isFetchingNextPage && (
            // role="status" は付けない。IntersectionObserver でスクロールの
            // たびに mount/unmount するため、role="status" だと連続スクロール
            // 中に読み上げが繰り返される（起動時 1 回だけの他 7 箇所とは頻度が違う）
            <p className="px-4 py-3 text-center text-xs text-muted-foreground">読み込み中…</p>
          )}

          {showLoadMoreButton && (
            <div className="px-4 py-4">
              <Button
                type="button"
                variant="outline"
                size="lg"
                className="w-full"
                onClick={() => void query.fetchNextPage()}
              >
                さらに読み込む
              </Button>
            </div>
          )}
        </>
      )}
      </PageContent>
      {selecting && (
        <div className="fixed inset-x-0 bottom-[var(--bottom-nav-height)] z-20 flex justify-center px-4 pb-2 md:bottom-0 md:pb-4">
          <div
            ref={selectionToolbarRef}
            role="toolbar"
            aria-label="選択した録画の操作"
            className="flex w-full max-w-3xl flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 shadow-lg"
          >
            <span className="mr-auto text-sm font-medium">{selected.size} 件を選択中</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={bulkBusy}
              onClick={() =>
                setSelected(
                  allLoadedSelected ? new Set() : new Set(recordings.map(({ id }) => id)),
                )
              }
            >
              {allLoadedSelected
                ? `読み込み済みの ${recordings.length} 件の選択を解除`
                : `読み込み済みの ${recordings.length} 件を選択`}
            </Button>
            {trash ? (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={bulkBusy || selected.size === 0}
                  onClick={() => void restoreSelected()}
                >
                  復元
                </Button>
                <AlertDialog open={purgeConfirmOpen} onOpenChange={setPurgeConfirmOpen}>
                  <AlertDialogTrigger
                    render={
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={bulkBusy || selected.size === 0}
                      >
                        完全削除
                      </Button>
                    }
                  />
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>{selected.size} 件を完全削除しますか？</AlertDialogTitle>
                      <AlertDialogDescription>
                        選択した録画の原本・変換後のファイル・サムネイルを削除します。取り消せません。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>キャンセル</AlertDialogCancel>
                      {/* 取り返しがつかない操作の確定は destructive（issue #467、
                          alert-dialog.tsx の規約）。 */}
                      <AlertDialogAction variant="destructive" onClick={() => void purgeSelected()}>
                        完全削除を予約する
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </>
            ) : (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={bulkBusy || selected.size === 0}
                onClick={() => void moveSelectedToTrash()}
              >
                <Trash2 data-icon="inline-start" />
                ごみ箱へ
              </Button>
            )}
            <Button type="button" variant="ghost" size="sm" disabled={bulkBusy} onClick={cancelSelection}>
              キャンセル
            </Button>
          </div>
        </div>
      )}
    </>
  )
}

/**
 * ViewTab はライブラリとごみ箱を切り替えるタブ。
 * フォーカスは `Button` と同じ明示リングを使い、ブラウザ既定の outline は消す。
 */
function ViewTab({
  active,
  onClick,
  label,
}: {
  active: boolean
  onClick: () => void
  label: string
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'border border-b-2 border-transparent px-1 py-1.5 text-xs transition-[color,background-color] outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11',
        // 下線だけを foreground にする。上と左右はフォーカス時だけ --ring の縁になり、
        // フォーカス中も選択の下線は foreground のまま残す。
        active
          ? 'border-foreground border-x-transparent border-t-transparent font-medium text-foreground focus-visible:border-b-foreground'
          : 'text-muted-foreground hover:text-foreground',
      )}
    >
      {label}
    </button>
  )
}
