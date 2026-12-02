import { useRouterState } from '@tanstack/react-router'
import { lazy } from 'react'

import { LazyModuleBoundary } from '@/components/lazy-module-boundary'
import { ListSkeleton, PageHeader } from '@/components/page'
import { HomeModeToggle } from '@/components/home-mode-toggle'
import { HomeWatchView, WatchBreakerBand } from '@/components/home-watch'
import { nextHourBoundary } from '@/lib/day-offset'
import { importLazyModule } from '@/lib/lazy-module'
import {
  readHomeModePreference,
  resolveHomeMode,
} from '@/lib/home-mode'
import { useNow } from '@/lib/use-now'
import { useHomeData } from '@/pages/home-data'

const LazyHomeOpsView = lazy(async () => {
  const module = await importLazyModule(() => import('@/components/home-ops'))()
  return { default: module.HomeOpsView }
})

/**
 * HomePage はホームのモードと共有時計を持つ。
 * クエリ購読は useHomeData に集め、見る / 管理の切替では enabled だけを変える。
 */
export function HomePage() {
  const locationSearch = useRouterState({ select: (state) => state.location.search }) as Record<
    string,
    unknown
  >
  const mode = resolveHomeMode(locationSearch.mode, readHomeModePreference())
  const nowMs = useNow({ intervalMs: 30_000, wakeAtMs: nextHourBoundary })
  const homeData = useHomeData(mode, nowMs)
  const headerActions = (
    <HomeModeToggle mode={mode} warningCount={homeData.warningCount} />
  )

  return (
    <>
      <PageHeader title="ホーム" actions={headerActions}>
        {mode === 'watch' &&
          !homeData.breakersPending &&
          homeData.breakers.length > 0 && (
            <WatchBreakerBand breakers={homeData.breakers} />
          )}
      </PageHeader>
      {mode === 'watch' ? (
        <HomeWatchView data={homeData.watch} />
      ) : (
        <LazyModuleBoundary
          loading={
            <div role="status" aria-label="管理画面を読み込み中">
              <ListSkeleton rows={4} />
            </div>
          }
          failureMessage="管理画面を読み込めませんでした"
        >
          <LazyHomeOpsView data={homeData.ops} />
        </LazyModuleBoundary>
      )}
    </>
  )
}
