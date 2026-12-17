import { useEffect, useRef, type RefObject } from 'react'

import { EmptyState, ErrorState, ListSkeleton, PageContent } from '@/components/page'
import {
  ProgramList,
  type ProgramListHandle,
  type ReservationActions,
} from '@/components/program-list'
import { Button } from '@/components/ui/button'
import { shouldAutoLoadNextPage, shouldShowLoadMoreButton } from '@/lib/auto-load'
import { domLayoutMeasurable } from '@/lib/list-virtualization'
import type { SiteProgram, SiteService } from '@/lib/all-sites-services'

interface ListQueryState {
  isError: boolean
  isPending: boolean
  isPlaceholderData: boolean
  hasNextPage: boolean
  isFetchingNextPage: boolean
  isFetchNextPageError: boolean
  fetchNextPage: () => Promise<unknown>
}

/** ProgramsListView はリストの表示と末尾の自動読み込みを所有する。 */
export function ProgramsListView({
  query,
  servicesPending,
  servicesError,
  onRetry,
  programs,
  serviceById,
  showSite,
  actions,
  listRef,
  latestWindowIsEmpty,
  conditionsAreActive,
  hasConditionMatches,
  conditionPending,
  now,
  onVisibleDayChange,
}: {
  query: ListQueryState
  servicesPending: boolean
  servicesError: boolean
  onRetry: () => void
  programs: SiteProgram[]
  serviceById: Map<string, SiteService>
  showSite: boolean
  actions: ReservationActions
  listRef: RefObject<ProgramListHandle | null>
  latestWindowIsEmpty: boolean
  conditionsAreActive: boolean
  hasConditionMatches: boolean
  /** 条件の一致集合を初めて取っている間。窓が空かどうかがまだ決まらない。 */
  conditionPending: boolean
  now: number
  onVisibleDayChange?: (dayOffset: number) => void
}) {
  const sentinelRef = useRef<HTMLDivElement>(null)
  // 番兵の <div> は、一覧が実際に描かれ、直近の窓が新しい表示行を追加したときにしか
  // 存在しない。IntersectionObserver を組み立てる effect を番兵の有無と無関係な値
  // （以前は `[showGrid]`）だけに依存させると、初回マウント時点では
  // sentinelRef.current がまだ null で、以後組み立て直されず自動読み込みが永遠に
  // 発火しない。番兵が DOM にあるかどうかを明示的な依存にして、描画されたタイミングで
  // 確実に組み立て直す。
  //
  // 条件の一致集合を待つ間は、全番組を出したまま番兵を置かない。置くと、一致しない
  // 窓でも番兵が見えて次の窓を取り、空窓で手動に切り替える導線を飛ばしてしまう。
  // 一覧の取得が一致集合より先に終わる（先読みのある）ときに起きる。
  const sentinelMounted =
    !query.isPending && !latestWindowIsEmpty && programs.length > 0 && !conditionPending
  const autoLoadAvailable = domLayoutMeasurable()
  // 自動読み込みの失敗は `query.isFetchNextPageError` で見る。起点・上限・絞り込みは
  // queryKey に入っているので、窓が変われば別クエリになり前の窓の失敗を引き継がない
  // （effect での明示リセットは不要）。`isFetchNextPageError` は
  // `isError && fetchMeta.fetchMore.direction === 'forward'`（@tanstack/query-core
  // 5.102.8 の infiniteQueryObserver.js。未検証: 版が上がると変わりうる）。
  const showLoadMoreButton =
    (latestWindowIsEmpty && query.hasNextPage) ||
    shouldShowLoadMoreButton({
      hasNextPage: query.hasNextPage,
      autoLoadAvailable,
      autoLoadFailed: query.isFetchNextPageError,
    })

  // IntersectionObserver を張り直さず、最新の Query 操作と状態を読む。
  const autoLoadStateRef = useRef({
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    autoLoadFailed: query.isFetchNextPageError,
    fetchNextPage: query.fetchNextPage,
  })
  useEffect(() => {
    autoLoadStateRef.current = {
      hasNextPage: query.hasNextPage,
      isFetchingNextPage: query.isFetchingNextPage,
      autoLoadFailed: query.isFetchNextPageError,
      fetchNextPage: query.fetchNextPage,
    }
  })

  useEffect(() => {
    if (!sentinelMounted || !domLayoutMeasurable()) return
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

  return (
    <PageContent>
      {query.isError || servicesError ? (
        <ErrorState onRetry={onRetry}>番組の取得に失敗しました</ErrorState>
      ) : query.isPending || servicesPending ? (
        <ListSkeleton />
      ) : (
        <>
          {programs.length === 0 && (
            <EmptyState>
              {conditionsAreActive && hasConditionMatches
                ? 'この時間帯に条件に一致する番組がありません'
                : 'この時間帯の番組がありません'}
            </EmptyState>
          )}
          <ProgramList
            ref={listRef}
            programs={programs}
            serviceById={serviceById}
            showSite={showSite}
            actions={actions}
            // プレースホルダ表示中（未キャッシュの日へジャンプして新しい日のデータを待って
            // いる間）は前の日の行が出ているので、その可視範囲から「いま見ている日」を
            // 通知しない。通知すると DayStrip のハイライトがジャンプ先から前の日へ一瞬戻る。
            onVisibleDayChange={query.isPlaceholderData ? undefined : onVisibleDayChange}
            now={now}
          />
        </>
      )}

      {/* 番兵。進行方向の自動読み込み（IntersectionObserver）はこれを見る。
          直近の窓が空なら番兵を外し、「次の時間帯を見る」ボタンで 1 窓ずつ進める。
          計測できない環境では監視対象を作らないだけで、要素自体は無害
          なので、通常窓では出したままにする。 */}
      {sentinelMounted && (
        <div
          ref={sentinelRef}
          data-testid="program-list-sentinel"
          aria-hidden
          className="h-px"
        />
      )}

      {showLoadMoreButton && (
        <div className="px-4 py-6">
          {query.isFetchNextPageError && (
            <p className="pb-2 text-center text-sm text-destructive">
              続きの取得に失敗しました
            </p>
          )}
          <Button
            variant="outline"
            size="lg"
            className="w-full"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage
              ? '読み込み中…'
              : latestWindowIsEmpty
                ? '次の時間帯を見る'
                : 'さらに読み込む'}
          </Button>
        </div>
      )}
    </PageContent>
  )
}
