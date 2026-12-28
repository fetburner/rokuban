import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { Link, useRouterState } from '@tanstack/react-router'
import { Tooltip } from '@base-ui/react/tooltip'
import {
  CalendarClock,
  Home,
  ListVideo,
  Menu,
  MoreHorizontal,
  Radio,
  ScanLine,
  Search,
  Settings2,
  Tv,
} from 'lucide-react'
import type { ComponentType } from 'react'
import { useEffect, useLayoutEffect, useRef, useId, useState } from 'react'

import { CircuitBreakerBanner } from '@/components/circuit-breaker-banner'
import { ConnectionBanner } from '@/components/connection-banner'
import { DialogOverlay } from '@/components/ui/dialog'
import { readHomeModePreference, resolveHomeMode } from '@/lib/home-mode'
import { useLiveEnabled } from '@/lib/capabilities'
import { cn } from '@/lib/utils'

/**
 * サイドバーの畳み状態を持続させる localStorage キー。
 * `lib/playback-position.ts` の `rokuban:<関心事>:...` という命名に揃える。
 */
const SIDEBAR_COLLAPSED_KEY = 'rokuban:sidebar:collapsed'

/** loadSidebarCollapsed は保存済みの畳み状態を返す。無い/読めない場合は false（展開）。 */
function loadSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
  } catch {
    // private mode 等で localStorage が使えない場合は展開扱い
    return false
  }
}

/** saveSidebarCollapsed は畳み状態を保存する。 */
function saveSidebarCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    // ignore
  }
}

type NavItem = {
  to: string
  label: string
  icon: ComponentType<{ className?: string }>
  /**
   * この項目を出すためにサーバー側で有効になっている必要がある機能
   * （`GET /api/capabilities`）。省略なら常に出す。
   */
  requires?: 'live'
}

/**
 * 主ナビゲーションの行き先。モバイルのボトムタブとデスクトップのサイドバーで
 * 同じ定義を使う（ルート定義は 1 つで、レイアウトだけが切り替わる）。
 *
 * 並びは実装順ではなく**触る頻度**で決める（docs/frontend/design.md §頻度 3 段）。
 * 単一世帯の運用を前提にした仮説であり、実測ではない:
 *
 * - 一等地: ホーム（毎回の起点。M8-3）・番組（これから録るものを眺める）・
 *   録画とシリーズ（視聴のたび）
 * - 中間: 予約（差分・重複の確認は毎日ではないが週次では触る）・
 *   ライブ（視聴のたびではないが番組ほど反復しない）
 * - 端: 検索・ルール（どちらも利用頻度は低い）・CM ロゴ（手動管理時だけ）
 *
 * ホーム（`/`）の新設（M8-3, issue #242）で番組表は `/programs` へ移設した。
 */
const navItems: NavItem[] = [
  { to: '/', label: 'ホーム', icon: Home },
  { to: '/programs', label: '番組', icon: Tv },
  { to: '/recordings', label: '録画', icon: ListVideo },
  { to: '/reservations', label: '予約', icon: CalendarClock },
  { to: '/live', label: 'ライブ', icon: Radio, requires: 'live' },
  { to: '/search', label: '検索', icon: Search },
  { to: '/rules', label: 'ルール', icon: Settings2 },
  { to: '/cm-logos', label: 'CM 検出のロゴ', icon: ScanLine },
]

/**
 * モバイルのボトムタブに常時出す項目数。残りは `MoreMenu`（「その他」）に畳む。
 *
 * 最上位の 3 個（ホーム・番組・録画）を常時タブに出し、予約は「その他」側へ
 * 下がる（M8-3）。**予約を常時タブに置いていた理由（「今夜これで録れているか」を
 * 録画と同じ頻度で確認する対象という仮説）は、ホームの新設でホーム自身が
 * その確認そのもの（今夜〜明日の予約セクション）を持つようになったため、
 * 確認の頻度はホームに移った。** この判断も元の仮説と同じく実測ではない
 * （docs/frontend/home.md 参照）。
 */
const MOBILE_PRIMARY_COUNT = 3

/**
 * useNavItems はこのデプロイで出してよいナビ項目を頻度順で返す。
 *
 * `live.enabled: false` のサーバーでは「ライブ」を落とす（issue #209）---
 * ライブのルートが登録されていないので、開いても中継が 404 になる
 * だけの「機能しない導線」になる。判断はサーバーの能力 API に一本化する
 * （`lib/capabilities.ts`。番組行の「ライブで見る」導線も同じ入口を使う）。
 *
 * **常時項目とその他の切れ目は「除外後の並び」に対して取る。** ただし今の
 * 並びでは差は出ない --- ライブは既に「その他」側（5 番目）にいるので、
 * 除外前に切っても結果は同じである（切り方を入れ替えて `app-shell.test.tsx`
 * を回し、20 件とも通ることを確認済み）。差が出るのは、この形の項目が将来
 * 常時タブ側（先頭 3 個）に来たとき: 除外前に切るとボトムタブが 3 個 +
 * その他に痩せるが、除外後に切れば常時 3 個は保たれる。
 */
function useNavItems(): { items: NavItem[]; primary: NavItem[]; more: NavItem[] } {
  const liveEnabled = useLiveEnabled()
  const items = navItems.filter((item) => item.requires !== 'live' || liveEnabled)
  return {
    items,
    primary: items.slice(0, MOBILE_PRIMARY_COUNT),
    more: items.slice(MOBILE_PRIMARY_COUNT),
  }
}

function useActivePath(): string {
  return useRouterState({ select: (s) => s.location.pathname })
}

function isActive(pathname: string, to: string): boolean {
  if (to === '/recordings') return pathname.startsWith('/recordings') || pathname === '/series'
  return to === '/' ? pathname === '/' : pathname.startsWith(to)
}

/**
 * MoreMenu はボトムタブの「その他」。頻度が低い項目（`useNavItems` の `more`）を
 * シートに畳んで、ボトムタブの本数を親指の届く 4 個に抑える。
 *
 * シートは中身の高さで止まるので、リンク 5 個だけの一覧なら低いシートで収まる。
 * 見た目（つまみ・角丸・セーフエリア・中央見出し・右の「完了」）は録画一覧の
 * 絞り込みシートに揃える。`ToolbarPanel` とは変更理由が異なるため共有しない。
 *
 * 固定されたボトムバーの上に重なるため、シートが画面下端に接するかは jsdom では
 * 測れない。実ブラウザでの合否は `e2e/channel-and-more-sheet.mjs` が担う。
 *
 * トリガー自身のアクティブ表示は、配下の項目（予約・ライブ・検索・ルール・CM ロゴ）の
 * いずれかが現在地のときに立てる。個々のリンクは自身のページに居るときだけ
 * `aria-current="page"` を持つのに対し、トリガーはページそのものではなく
 * 「その他」という集合の現在地を表すので `aria-current="true"` を使う
 * （両方 `undefined` にならないよう、両方向をテストで固定する）。
 *
 * 中身は `useNavItems` が決める（`live.enabled: false` なら「ライブ」は
 * 落ちて予約・検索・ルール・CM ロゴの 4 個になる。issue #209）。
 *
 */
function MoreMenu({ pathname, items }: { pathname: string; items: NavItem[] }) {
  const [open, setOpen] = useState(false)
  const active = items.some((item) => isActive(pathname, item.to))
  const titleId = useId()

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Trigger
        aria-current={active ? 'true' : undefined}
        // min-h-14 で最小タップ領域（44px 以上）を確保する。他タブと高さを揃える
        className={cn(
          'flex min-h-14 w-full flex-col items-center justify-center gap-0.5 text-xs transition-colors',
          active ? 'text-primary' : 'text-muted-foreground',
        )}
      >
        <MoreHorizontal className="size-5" />
        その他
      </DialogPrimitive.Trigger>
      <DialogPrimitive.Portal>
        <DialogOverlay />
        <DialogPrimitive.Popup
          className="fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] flex-col rounded-t-2xl bg-card pt-2 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-foreground shadow-lg outline-none"
        >
          <div aria-hidden className="mx-auto h-1 w-9 shrink-0 rounded-full bg-border" />
          <div className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center px-2 pb-1">
            <span />
            <DialogPrimitive.Title id={titleId} className="text-base font-semibold">その他</DialogPrimitive.Title>
            <DialogPrimitive.Close className="h-11 justify-self-end rounded-lg px-3 text-base font-semibold text-primary hover:bg-muted">
              完了
            </DialogPrimitive.Close>
          </div>
          <nav aria-labelledby={titleId} className="min-h-0 overflow-y-auto px-4 pb-1">
            <ul className="flex flex-col gap-0.5">
              {items.map(({ to, label, icon: Icon }) => {
                const itemActive = isActive(pathname, to)
                return (
                  <li key={to}>
                    <Link
                      to={to}
                      aria-current={itemActive ? 'page' : undefined}
                      onClick={() => setOpen(false)}
                      className={cn(
                        'flex min-h-11 items-center gap-2 rounded-md px-3 py-2.5 text-sm transition-colors',
                        itemActive
                          ? 'bg-muted font-medium text-foreground'
                          : 'text-foreground hover:bg-muted/60',
                      )}
                    >
                      <Icon className="size-4 shrink-0" />
                      {label}
                    </Link>
                  </li>
                )
              })}
            </ul>
          </nav>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/**
 * BottomTabs はモバイル向けの主ナビゲーション。
 *
 * 下端にぴったり付けず `env(safe-area-inset-bottom)` + 最低 8px の余白を空ける。
 * iOS のホームインジケータと重なるのを防ぎ、Android のジェスチャーナビの
 * 「下端から上スワイプでホーム」領域からも離す。
 *
 * 常時表示するのは `useNavItems` の `primary`（頻度の一等地）+
 * 「その他」の項目まで。決めた理由は誤タップ対策ではなく、頻度の低い
 * 5 項目（予約・ライブ・検索・ルール・CM ロゴ）を畳んで一等地のタブを広く取ること
 * （実測 @390px: 4 タブ = 97.5px/個。`min-h-14` が確保する最小タップ領域
 * 44px は満たす）。**畳まずに全項目を常時タブへ並べた場合の値は M8-3 で
 * 項目数が 7→8 に増えたため、以前測った「6 タブ = 65px/個」という比較対象
 * 自体が無くなった --- 7 タブでの値は測り直していない。** 「畳む」という
 * 結論は項目数が増えても変わらない（畳まなければ一等地が今より狭くなる
 * 一方なので）が、根拠として持ち出していた数字が古くなっていたぶんは
 * 削った（測っていない数字を書かない）。
 */
function BottomTabs() {
  const pathname = useActivePath()
  const { primary, more } = useNavItems()

  return (
    <nav
      aria-label="主ナビゲーション"
      // `data-testid`: `web/e2e/programs-bottom-nav.mjs` がこのタブの実際の
      // 描画高さ（border 込み）を直接測り、`main` の `padding-bottom`
      // （`--bottom-nav-height`）と一致するかを見るための目印。
      data-testid="bottom-nav"
      // 上辺の境界線の太さは `--bottom-nav-border`（index.css）から取る。
      // `--bottom-nav-height` が同じ変数を足しているので、太さを変えても
      // `main` の下パディングが自動で追従する（同じ 1px を 2 箇所に書かない）。
      className="fixed inset-x-0 bottom-0 z-20 border-t-[length:var(--bottom-nav-border)] border-border bg-background/95 pb-[var(--bottom-nav-inset)] backdrop-blur safe-area-inline md:hidden"
    >
      <ul className="flex">
        {primary.map(({ to, label, icon: Icon }) => {
          const active = isActive(pathname, to)
          return (
            <li key={to} className="flex-1">
              <Link
                to={to}
                aria-current={active ? 'page' : undefined}
                // min-h-14 で最小タップ領域（44px 以上）を確保する
                className={cn(
                  'flex min-h-14 flex-col items-center justify-center gap-0.5 text-xs transition-colors',
                  active ? 'text-primary' : 'text-muted-foreground',
                )}
              >
                <Icon className="size-5" />
                {label}
              </Link>
            </li>
          )
        })}
        <li className="flex-1">
          <MoreMenu pathname={pathname} items={more} />
        </li>
      </ul>
    </nav>
  )
}

/**
 * Sidebar はデスクトップ向けの主ナビゲーション。
 *
 * `sticky top-0` + `h-dvh` でビューポートに固定する。`position: fixed` にして
 * 本文側に手動 margin を持たせる形は取らない —— サイドバーは flex のフローに
 * 残ったままなので、本文の左オフセットは flex レイアウトが自動で確保する。
 * 中身（ロゴ行 + ナビ項目）は `flex flex-col` にして、ナビ項目側だけ
 * `overflow-y-auto` にする。画面が低くて項目が入りきらない場合に、
 * ロゴ・トグル行を固定したままナビ項目だけ縦スクロールできるようにするため。
 *
 * ハンバーガートグルで幅 `w-48`（展開）⟷ `w-[52px]`（アイコンのみのレール）
 * を切り替える。**完全に隠さない**のは、トグル自体をレールの先頭に常駐させて
 * どのページからでも展開に戻せるようにするため。
 * `pages/reservation-detail.tsx` は他ページと違い `components/page.tsx` の
 * `PageHeader` を使わず独自の `<header>` を持つため、トグルをヘッダー側に
 * 置く設計だとこのページだけサイドバーを戻す手段が無くなる。ページ側に
 * 「トグルを置いてもらう」協力を要求しない形として、サイドバー自身に
 * トグルを持たせている。
 *
 * 畳んだ状態でもラベルは DOM から消さず `sr-only` にする。アイコンだけの
 * 見た目でも `getByRole('link', { name: label })` が引ける（スクリーン
 * リーダーの読み上げ名も失わない）。視覚的な名前は Base UI の Tooltip で補う。
 */
function Sidebar() {
  const pathname = useActivePath()
  const { items } = useNavItems()
  const [collapsed, setCollapsed] = useState(() => loadSidebarCollapsed())

  useEffect(() => {
    saveSidebarCollapsed(collapsed)
  }, [collapsed])

  const toggleLabel = collapsed ? 'ナビゲーションを開く' : 'ナビゲーションを畳む'

  return (
    <nav
      aria-label="主ナビゲーション"
      className={cn(
        'sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-border md:flex',
        collapsed ? 'w-[52px]' : 'w-48',
      )}
    >
      <div
        className={cn(
          'flex shrink-0 items-center gap-2 py-4',
          collapsed ? 'justify-center px-0' : 'px-3',
        )}
      >
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
          aria-label={toggleLabel}
          title={toggleLabel}
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          <Menu className="size-5" />
        </button>
        {!collapsed && (
          <span className="truncate text-lg font-semibold tracking-tight">Rokuban</span>
        )}
      </div>
      {/* 最初の tooltip は意図して止まったときに出し、以降はレールをなぞって名前を
          確認しやすいよう、隣接項目への移動時は共有 Provider が遅延を省く。 */}
      <Tooltip.Provider delay={300}>
        <ul className="flex flex-1 flex-col gap-1 overflow-y-auto px-2 pb-2">
          {items.map(({ to, label, icon: Icon }) => {
            const active = isActive(pathname, to)
            const link = (
              <Link
                to={to}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  collapsed && 'justify-center px-2',
                  active
                    ? 'bg-foreground font-medium text-background focus-visible:ring-offset-2 focus-visible:ring-offset-background'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <Icon className="size-4 shrink-0" />
                <span className={cn(collapsed && 'sr-only')}>{label}</span>
              </Link>
            )

            return (
              <li key={to}>
                {collapsed ? (
                  <Tooltip.Root>
                    <Tooltip.Trigger render={link} />
                    <Tooltip.Portal>
                      <Tooltip.Positioner
                        side="right"
                        align="center"
                        sideOffset={8}
                        className="isolate z-50"
                      >
                        <Tooltip.Popup
                          role="tooltip"
                          className="rounded-md bg-popover px-2 py-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10"
                        >
                          {label}
                        </Tooltip.Popup>
                      </Tooltip.Positioner>
                    </Tooltip.Portal>
                  </Tooltip.Root>
                ) : (
                  link
                )}
              </li>
            )
          })}
        </ul>
      </Tooltip.Provider>
    </nav>
  )
}

/**
 * StickyBanners は接続断バナー（`ConnectionBanner`）とサーキットブレーカー
 * バナー（`CircuitBreakerBanner`）を 1 つの sticky スタックにまとめる。
 *
 * どちらも「発動中のときだけ描画され、高さが変わりうる」居座り通知。個別に
 * `sticky top-0` にすると同じ top:0 のきょうだいが重なる（sticky は兄弟の
 * 高さを自動で避けない）ので、外側のこのコンテナだけを sticky にし、合計の
 * 描画高さを `--sticky-banners-height` に publish する。`PageHeader`
 * （components/page.tsx）や各ページの独自ヘッダはこの 1 つの変数だけを見れば
 * よい。
 */
function StickyBanners() {
  const ref = useRef<HTMLDivElement>(null)
  const location = useRouterState({
    select: (state) => ({ pathname: state.location.pathname, search: state.location.search }),
  })
  const watchHome =
    location.pathname === '/' &&
    resolveHomeMode(
      (location.search as Record<string, unknown>).mode,
      readHomeModePreference(),
    ) === 'watch'

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const publish = () => {
      document.documentElement.style.setProperty('--sticky-banners-height', `${el.offsetHeight}px`)
    }
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(el)
    return () => {
      observer.disconnect()
      document.documentElement.style.setProperty('--sticky-banners-height', '0px')
    }
  }, [])

  return (
    <div ref={ref} className="sticky top-0 z-20">
      <ConnectionBanner />
      {/* ホーム「見る」には同じブレーカーを読む側の帯で一度だけ表示する。 */}
      {!watchHome && <CircuitBreakerBanner />}
    </div>
  )
}

/**
 * AppShell は全ページ共通の外枠。
 * モバイルはボトムタブ、`md` 以上はサイドバーに切り替わる。
 */
export function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen bg-background text-foreground safe-area-inline">
      <a
        href="#main"
        className="sr-only z-50 rounded-md bg-background text-sm font-medium text-foreground shadow-md focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:px-3 focus:py-2 focus:outline-none focus:ring-2 focus:ring-ring"
      >
        本文へ移動
      </a>
      <Sidebar />
      {/* 本文のはみ出しをこの列で止める最後の守り。横にはみ出した要素が 1 つでもあると、
          モバイルのブラウザは表示領域の計算を文書の幅へ広げ、fixed のボトムタブを画面の外へ
          置く（issue #2751）。`hidden` ではなく `clip` にするのは、スクロール容器を作らず、
          中の sticky・文書スクロール・位置の復元をそのまま使うため。md 以上はボトムタブが無く、
          切ると行のフォーカスリングの左端が欠けるので切らない。はみ出しそのものは
          直した扱いにしない: e2e はこの列の scrollWidth と要素の矩形で落とす
          （docs/frontend/shell.md「はみ出しを本文の列で止める」）。 */}
      <div data-testid="app-content" className="flex min-w-0 flex-1 flex-col max-md:overflow-x-clip">
        {/* 接続断・サーキットブレーカーの居座り通知は、どのページでも見えるよう
            ルーティングされる children の外・全ページ共通の位置に置く */}
        <StickyBanners />
        {/* モバイルではボトムタブの実寸ぶんを下に確保し、ドキュメント最下端まで
            スクロールしたときに末行を完全に読める到達可能性を保証する。タブは
            fixed のオーバーレイのままなので、途中のスクロール位置で行が裏に入る
            ことは仕様として受け入れる（docs/frontend/scroll.md「ボトムタブの裏に
            隠れる行」）。 */}
        <main
          id="main"
          tabIndex={-1}
          className="min-w-0 flex-1 pb-[var(--bottom-nav-height)] md:pb-0"
        >
          {children}
        </main>
      </div>
      <BottomTabs />
    </div>
  )
}
