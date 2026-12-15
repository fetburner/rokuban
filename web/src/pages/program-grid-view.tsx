import { useEffect, useState } from 'react'
import { X } from 'lucide-react'

import { CapacityBandLabels, CapacityBands } from '@/components/capacity-band'
import { ProgramDialogPanel } from '@/components/program-dialog-panel'
import { GenreLegend, ProgramGrid } from '@/components/program-grid'
import { EmptyState, ErrorState, ListSkeleton } from '@/components/page'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent } from '@/components/ui/dialog'
import type { CapacityOverage } from '@/api/generated'
import type { ReservationActions } from '@/components/program-list'
import { programIdentity, siteServiceKey, type SiteProgram, type SiteService } from '@/lib/all-sites-services'
import type { TimeAxis, UnloadedRange } from '@/lib/epg-grid'

/**
 * ProgramGridView はグリッド表示。選択した番組を通常ダイアログで開く。
 *
 * セルの中に予約ボタンや詳細を作り込まない。セルの高さは放送時間そのもの
 * （5 分番組は 10px）なので、そこに操作を置くと押せない番組ができる。
 * セル選択時はリスト行ではなく `ProgramDialogPanel` を開く。予約・取消・詳細・
 * encode 規則・重なり警告は chrome なしの共有部品で揃え、リスト専用の折りたたみや
 * 右端幅アニメーションはダイアログへ持ち込まない。
 */
export function ProgramGridView({
  axis,
  nowSnapshot,
  preserveTimeOnAxisAdvance,
  programs,
  services,
  serviceById,
  overages,
  actions,
  isPending,
  isError,
  onRetry,
  unloadedRanges,
  onRetryUnloaded,
  scrollToMs,
  showSite,
  selectedGenres,
  onToggleGenre,
  matchedProgramIds,
}: {
  axis: TimeAxis
  /** 親の再レンダー時刻。placeholder 中も現在時刻の線・セル判定を遅らせない。 */
  nowSnapshot: number
  /** 「今日」の軸が時刻とともに進む場合、表示中の絶対時刻を保つ。 */
  preserveTimeOnAxisAdvance: boolean
  programs: SiteProgram[]
  services: SiteService[]
  serviceById: Map<string, SiteService>
  /** チューナーが不足している区間。番組ではなく区間として帯に描く（M2-10）。 */
  overages: readonly CapacityOverage[]
  actions: ReservationActions
  isPending: boolean
  isError: boolean
  /** isError のときの再試行（番組・チャンネルの両方の取得を取り直す）。 */
  onRetry: () => void
  /** 軸のうちまだ番組が届いていない区間。`ProgramGrid` に帯として描かせる。 */
  unloadedRanges?: readonly UnloadedRange[]
  /** 未取得の区間の取得に失敗したときの再試行。 */
  onRetryUnloaded?: () => void
  /** グリッドの初期スクロール先（issue #233 M6-5）。`ProgramGrid` にそのまま渡す。 */
  scrollToMs?: number
  showSite: boolean
  selectedGenres: ReadonlySet<number>
  onToggleGenre: (genre: number) => void
  matchedProgramIds?: ReadonlySet<string>
}) {
  const [selectedProgramId, setSelectedProgramId] = useState<string | null>(null)

  // 日付やサービスを変えると選択中の番組が消えることがある。id ではなく
  // 実体を引き直して、消えていれば選択も無かったことにする。
  const selected = programs.find((p) => programIdentity(p.site, p.programId) === selectedProgramId)

  // `open` はこの `selected` からの導出なので、選択中の番組が（背景の
  // invalidate が一時的に欠けた一覧を返す等で）一覧から消えると、Dialog は
  // `onOpenChange` を発火せずただ閉じるだけで `selectedProgramId` は古いまま
  // 残る。番組が一覧へ戻ってきたときにモーダルが勝手に再オープンしないよう、
  // 消えた時点で選択も明示的に手放す（レビュー指摘。落ちるテストで確認済み）。
  useEffect(() => {
    if (selectedProgramId === null || selected !== undefined) return
    // oxlint-disable-next-line react/set-state-in-effect -- 外部データ（番組一覧）が選択中の番組を手放したことへ画面状態を同期する
    setSelectedProgramId(null)
  }, [selected, selectedProgramId])

  const closeSelectedProgram = () => setSelectedProgramId(null)

  if (isError) return <ErrorState onRetry={onRetry}>番組の取得に失敗しました</ErrorState>
  if (isPending) return <ListSkeleton />
  if (programs.length === 0) {
    // 先頭の数時間に番組が無くても、残りが届けば列ができる。「番組がない」と
    // 言い切るのは、軸の全体が届いてから。
    if (unloadedRanges?.some((range) => range.state === 'loading')) return <ListSkeleton />
    if ((unloadedRanges?.length ?? 0) > 0) {
      return (
        <ErrorState onRetry={onRetryUnloaded ?? onRetry}>番組の取得に失敗しました</ErrorState>
      )
    }
    return <EmptyState>この時間帯の番組がありません</EmptyState>
  }

  return (
    <div
      className="flex flex-col"
      // 高さの予算はここで決める。ページ全体がスクロールするとグリッドの
      // ヘッダ（sticky）が画面外へ出てしまう。
      style={{
        height:
          'calc(100dvh - var(--page-header-height, 0px) - var(--sticky-banners-height, 0px))',
      }}
    >
      <GenreLegend selectedGenres={selectedGenres} onToggle={onToggleGenre} />
      <Dialog
        open={selected !== undefined}
        onOpenChange={(open) => {
          if (!open) closeSelectedProgram()
        }}
      >
        {selected && (
          <DialogContent
            // Popup 自体はスクロールさせない（flex flex-col で `grid` を
            // 上書きし、overflow-hidden で `overflow-y-auto` を上書きする）。
            // 閉じるボタンはこの非スクロールの箱に対して absolute 配置なので、
            // 番組概要が長くて中身がスクロールしても画面外へ出ない。
            className="flex max-w-2xl flex-col overflow-hidden p-0"
            data-testid="program-dialog"
          >
            <DialogClose
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="閉じる"
                  className="absolute top-3 right-3 z-10"
                >
                  <X />
                </Button>
              }
            />
            <div
              className="min-h-0 flex-1 overflow-y-auto p-6"
              data-testid="program-dialog-body"
            >
              {/* key は選択番組の identity に紐づける。選択対象が差し替わる経路でも
                  ダイアログのエンコード設定の下書きを別番組へ渡さない。 */}
              <ProgramDialogPanel
                key={programIdentity(selected.site, selected.programId)}
                program={selected}
                siteName={showSite ? selected.site : undefined}
                serviceName={
                  serviceById.get(
                    siteServiceKey(selected.site, selected.networkId, selected.serviceId),
                  )?.name
                }
                reserved={actions.reservedProgramIds.has(
                  programIdentity(selected.site, selected.programId),
                )}
                pending={actions.isBusy(selected)}
                reservationStateUnknown={actions.reservationStateUnknown}
                overlaps={actions.overlapsFor(selected)}
                onReserve={(overrides) => actions.reserve(selected, overrides)}
                onCancel={() => actions.cancel(selected)}
                onClearIntent={() => actions.clearIntent(selected)}
              />
            </div>
          </DialogContent>
        )}
      </Dialog>
      <div className="min-h-0 flex-1">
        <ProgramGrid
          services={services}
          programs={programs}
          axis={axis}
          nowSnapshot={nowSnapshot}
          preserveTimeOnAxisAdvance={preserveTimeOnAxisAdvance}
          reservationByProgramId={actions.reservedProgramIds}
          selectedProgramId={selected ? programIdentity(selected.site, selected.programId) : null}
          onSelect={(program) => setSelectedProgramId(programIdentity(program.site, program.programId))}
          scrollToMs={scrollToMs}
          showSite={showSite}
          matchedProgramIds={matchedProgramIds}
          unloadedRanges={unloadedRanges}
          onRetryUnloaded={onRetryUnloaded}
          // 帯はセルより上・ヘッダより下の層に入る。軸を受け取って同じ
          // spanToPx を通すので、帯と番組セルは同じ時刻で必ず同じ位置に来る。
          // `announce` は site の最初の走だけ true --- GR + BS を両方持つ site は
          // 走が 2 本に分かれるため、両方 true のままだと sr-only が重複する。
          siteOverlay={(gridAxis, site, isFirstRunForSite) => (
            <CapacityBands
              axis={gridAxis}
              overages={overages}
              site={site}
              showSite={showSite}
              announce={isFirstRunForSite}
            />
          )}
          // 帯の見えるラベルは時間軸列に出す（局の列の番組セルと重ならない。
          // issue #460。docs/frontend/programs.md「容量超過の帯とバッジ」）
          gutterOverlay={(gridAxis) => (
            <CapacityBandLabels axis={gridAxis} overages={overages} showSite={showSite} />
          )}
        />
      </div>
    </div>
  )
}
