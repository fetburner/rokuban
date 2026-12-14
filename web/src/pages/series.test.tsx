import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { render } from '@testing-library/react'

import type { LabelRule, LabelRuleInput, RecordingShelf } from '@/api/generated'
import { ToastProvider } from '@/components/toaster'
import { SeriesPage } from '@/pages/series'
import { createLoadedAppRouter } from '@/test/app-router'
import { type ApiRoutes, jsonResponse, stubApi } from '@/test/api-stub'
import { renderInRouter } from '@/test/router'

function labelRule(
  id: number,
  keyword: string,
  value: string,
  valueKey: string,
  priority = 0,
): LabelRule {
  return {
    id,
    key: 'series',
    keyword,
    value,
    priority,
    valueKey,
    createdAt: '2026-09-29T00:00:00Z',
    updatedAt: '2026-09-29T00:00:00Z',
  }
}

function shelf(
  value: string | null,
  title: string,
  count: number,
  playableCount: number,
  latestStartAt: string,
  representativeId = 1,
): RecordingShelf {
  return {
    ...(value === null ? {} : { value }),
    title,
    count,
    playableCount,
    unwatchedCount: 0,
    latestStartAt,
    representativeId,
    thumbnailUrl: `/api/media/recordings/${representativeId}/thumbnail?fixture=1`,
    thumbnailSmallUrl: `/api/media/recordings/${representativeId}/thumbnail?size=small&fixture=1`,
  }
}

const shelves: RecordingShelf[] = [
  shelf('NHK高校講座', 'NHK高校講座　日本史　第1回', 120, 100, '2026-01-03T00:00:00Z', 11),
  shelf('作品X', 'アニメ　作品X　第2話', 5, 0, '2026-01-02T00:00:00Z', 12),
  shelf('単発', '単発の特番', 1, 1, '2026-01-04T00:00:00Z', 13),
  shelf(null, '【特集】', 2, 0, '2026-01-05T00:00:00Z', 14),
]

const rule: LabelRule = {
  id: 1,
  key: 'series',
  keyword: '日本史',
  value: 'NHK高校講座',
  priority: 5,
  valueKey: 'NHK高校講座',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
}

/**
 * seriesRoutes は、このファイルの大半のテストが共通に使う応答。
 * 値の正規化（最初の空白で切る）はこの画面のテスト用の近似で、サーバーの規則そのものではない。
 */
const seriesRoutes = {
  'GET /api/recording-shelves': shelves,
  'GET /api/label-rule-value-key': ({ url }) => ({
    valueKey: (url.searchParams.get('value') ?? '').split(' ')[0] ?? '',
  }),
} satisfies ApiRoutes

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('SeriesPage', () => {
  it('サーバーが棚を集計している間（503）は失敗ではなく集計中と出す', async () => {
    stubApi({
      ...seriesRoutes,
      'GET /api/recording-shelves': () => jsonResponse({ error: 'recording shelves are being aggregated' }, 503),
    })
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    expect(await within(content).findByText('シリーズを集計しています')).toBeInTheDocument()
    expect(within(content).queryByText('シリーズの取得に失敗しました')).not.toBeInTheDocument()
  })

  it('件数 1 と見られる件数 0 の棚も表示し、NULL の棚だけを除外する', async () => {
    stubApi(seriesRoutes)
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    expect(await within(content).findByText('単発')).toBeInTheDocument()
    expect(await within(content).findByText('作品X')).toBeInTheDocument()
    expect(within(content).getAllByTestId('series-shelf-meta').map((meta) => meta.textContent)).toContain(
      '見られる 0 件 · 1/2(金)',
    )
    expect(within(content).queryByText('【特集】')).not.toBeInTheDocument()
  })

  it('タイル全体を代表録画の番組ハブへリンクする', async () => {
    stubApi(seriesRoutes)
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    await within(content).findByRole('link', { name: 'NHK高校講座のシリーズ' })
    expect(within(content).getByRole('link', { name: 'NHK高校講座のシリーズ' })).toHaveAttribute(
      'href',
      '/recordings/11/series',
    )
  })

  it('サムネイルは棚が返した thumbnailSmallUrl をそのまま使う', async () => {
    stubApi(seriesRoutes)
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    const link = await within(content).findByRole('link', { name: 'NHK高校講座のシリーズ' })
    expect(link.querySelector('img')).toHaveAttribute('src', '/api/media/recordings/11/thumbnail?size=small&fixture=1')
  })

  it('既定は新着順で、件数順・名前順へ切り替えられる（先頭が 3 通りとも異なる）', async () => {
    const user = userEvent.setup()
    // 名前順の先頭 = アニメA、件数順の先頭 = ドラマB、新着順の先頭 = バラエティC。
    stubApi({
      ...seriesRoutes,
      'GET /api/recording-shelves': [
        shelf('ドラマB', 'ドラマ　B　第1話', 50, 50, '2026-01-02T00:00:00Z', 21),
        shelf('バラエティC', 'バラエティ　C', 10, 10, '2026-01-09T00:00:00Z', 22),
        shelf('アニメA', 'アニメ　A　第1話', 3, 3, '2026-01-01T00:00:00Z', 23),
      ],
    })
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    await within(content).findByRole('link', { name: 'アニメAのシリーズ' })
    const order = () =>
      within(content)
        .getAllByRole('link', { name: /のシリーズ$/ })
        .map((link) => link.getAttribute('href'))
    expect(order()).toEqual(['/recordings/22/series', '/recordings/21/series', '/recordings/23/series'])

    await user.selectOptions(screen.getByLabelText('シリーズの並び順'), 'count')
    expect(order()).toEqual(['/recordings/21/series', '/recordings/22/series', '/recordings/23/series'])

    await user.selectOptions(screen.getByLabelText('シリーズの並び順'), 'name')
    expect(order()).toEqual(['/recordings/23/series', '/recordings/21/series', '/recordings/22/series'])
  })

  it('分類ルールの valueKey と一致する棚にだけ手動の札を付ける', async () => {
    stubApi({
      ...seriesRoutes,
      'GET /api/label-rules': [rule],
    })
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    const manual = await within(content).findByRole('link', { name: 'NHK高校講座のシリーズ' })
    expect(within(manual).getByText('手動')).toBeInTheDocument()
    expect(within(content).getByRole('link', { name: '作品Xのシリーズ' })).not.toHaveTextContent('手動')
  })

  it('valueKey が一致する棚に札を付け、名前に分類ルールの生の値を出さない', async () => {
    // 値 `NHK高校講座 数学I` は正規化で棚 `NHK高校講座` に落ちる（value !== valueKey）。
    stubApi({
      ...seriesRoutes,
      'GET /api/label-rules': [{ ...rule, value: 'NHK高校講座 数学I', valueKey: 'NHK高校講座' }],
    })
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    const manual = await within(content).findByRole('link', { name: 'NHK高校講座のシリーズ' })
    const shelfList = within(content).getByRole('list', { name: 'シリーズ一覧' })
    expect(within(manual).getByText('手動')).toBeInTheDocument()
    expect(within(shelfList).queryByText(/数学I/)).not.toBeInTheDocument()
    expect(within(content).getByRole('link', { name: '作品Xのシリーズ' })).not.toHaveTextContent('手動')
  })

  it('棚の value と等しいだけで valueKey が違うルールには札を付けない', async () => {
    stubApi({
      ...seriesRoutes,
      'GET /api/label-rules': [{ ...rule, value: 'NHK高校講座', valueKey: '別のキー' }],
    })
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    const link = await within(content).findByRole('link', { name: 'NHK高校講座のシリーズ' })
    // fetch が呼ばれただけではルールはまだ描かれていない。描かれてから否定を確かめる。
    const manager = within(content).getByRole('region', { name: 'シリーズ分類' })
    await within(manager).findByText('「日本史」→ NHK高校講座')
    expect(link).not.toHaveTextContent('手動')
  })

  it('分類ルールの管理を棚の後ろに置き、一覧を API の順で表示する', async () => {
    stubApi({
      ...seriesRoutes,
      'GET /api/label-rules': [
        labelRule(1, '日本史', '日本史', '日本史', 5),
        labelRule(2, '数学', '数学', '数学'),
      ],
    })
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    const shelfList = await within(content).findByRole('list', { name: 'シリーズ一覧' })
    const manager = await within(content).findByRole('region', { name: 'シリーズ分類' })
    expect(
      shelfList.compareDocumentPosition(manager) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    const first = within(manager).getByText('「日本史」→ 日本史')
    const second = within(manager).getByText('「数学」→ 数学')
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('分類ルールの取得に失敗したら、エラーを 1 か所だけ示して手動バッジを出さない', async () => {
    stubApi({
      ...seriesRoutes,
      'GET /api/label-rules': [labelRule(1, '作品X', '作品X', '作品X')],
    })
    const base = globalThis.fetch
    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/label-rules' && (init?.method ?? 'GET') === 'GET') {
        return Promise.resolve(jsonResponse({ error: 'boom' }, 500))
      }
      return base(input, init)
    }) as typeof fetch
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    const manager = await within(content).findByRole('region', { name: 'シリーズ分類' })
    await within(manager).findByText(/分類ルールの取得に失敗しました（「手動」の表示を省略しています）/)
    expect(within(manager).getByRole('button', { name: /再試行/ })).toBeInTheDocument()
    expect(within(content).getAllByText(/「手動」の表示を省略/)).toHaveLength(1)
    expect(within(content).queryByText('手動')).not.toBeInTheDocument()
  })

  it('作成後に一覧と同じ label_rules クエリが更新され、棚の手動バッジも付く', async () => {
    const user = userEvent.setup()
    let rules: LabelRule[] = []
    const api = stubApi({
      ...seriesRoutes,
      'GET /api/label-rules': () => rules,
      'POST /api/label-rules': ({ body }) => {
        const input = body as LabelRuleInput
        const created = labelRule(99, input.keyword, input.value, input.value, input.priority)
        rules = [...rules, created]
        return created
      },
    })
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    const manager = await within(content).findByRole('region', { name: 'シリーズ分類' })
    await user.click(within(manager).getByRole('button', { name: '分類ルールを作成' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('キーワード'), '作品X')
    expect(within(dialog).getByLabelText('棚のキー')).toHaveValue('作品X')
    await user.click(within(dialog).getByRole('button', { name: '作成' }))

    await waitFor(() => {
      expect(api.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
        { keyword: '作品X', value: '作品X', priority: 0 },
      ])
      expect(within(manager).getByText('「作品X」→ 作品X')).toBeInTheDocument()
      expect(within(content).getByRole('link', { name: '作品Xのシリーズ' })).toHaveTextContent('手動')
    })
    expect(
      api.calls.filter((c) => c.method === 'GET' && c.url.pathname === '/api/label-rules').length,
    ).toBeGreaterThanOrEqual(2)
  })

  it('分類ルールを作成すると棚のキーが追従し、入力中の実効キーを示す', async () => {
    const user = userEvent.setup()
    stubApi(seriesRoutes)
    renderInRouter(<SeriesPage />, { path: '/series' })

    const manager = await screen.findByRole('region', { name: 'シリーズ分類' })
    await user.click(within(manager).getByRole('button', { name: '分類ルールを作成' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('キーワード'), '烏は主を選ばない')
    expect(within(dialog).getByLabelText('棚のキー')).toHaveValue('烏は主を選ばない')

    await user.clear(within(dialog).getByLabelText('棚のキー'))
    await user.type(within(dialog).getByLabelText('棚のキー'), 'NHK高校講座 第2期')
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      'この値は棚キー NHK高校講座 として扱われます',
    )
  })

  it('分類ルールを編集すると PATCH に変更後の内容が飛ぶ', async () => {
    const user = userEvent.setup()
    const api = stubApi({
      ...seriesRoutes,
      'GET /api/label-rules': [labelRule(7, '日本史', '日本史', '日本史', 5)],
      'PATCH /api/label-rules/:id': ({ params, body }) => {
        const input = body as LabelRuleInput
        return labelRule(Number(params.id), input.keyword, input.value, input.value, input.priority)
      },
    })
    renderInRouter(<SeriesPage />, { path: '/series' })

    const manager = await screen.findByRole('region', { name: 'シリーズ分類' })
    await within(manager).findByText('「日本史」→ 日本史')
    await user.click(within(manager).getByRole('button', { name: '編集' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: '分類ルールを編集' })).toBeInTheDocument()
    expect(within(dialog).getByLabelText('キーワード')).toHaveValue('日本史')
    await user.clear(within(dialog).getByLabelText('優先度'))
    await user.type(within(dialog).getByLabelText('優先度'), '9')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(
        api.calls
          .filter((c) => c.method === 'PATCH')
          .map((c) => ({ id: Number(c.params.id), body: c.body })),
      ).toEqual([{ id: 7, body: { keyword: '日本史', value: '日本史', priority: 9 } }]),
    )
  })

  it('分類ルールは削除確認後に DELETE し、棚の手動バッジも更新する', async () => {
    const user = userEvent.setup()
    let rules: LabelRule[] = [rule]
    const api = stubApi({
      ...seriesRoutes,
      'GET /api/label-rules': () => rules,
      'DELETE /api/label-rules/:id': ({ params }) => {
        rules = rules.filter((r) => r.id !== Number(params.id))
      },
    })
    const deletedIds = () =>
      api.calls.filter((c) => c.method === 'DELETE').map((c) => Number(c.params.id))
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    const manager = await within(content).findByRole('region', { name: 'シリーズ分類' })
    const manual = await within(content).findByRole('link', { name: 'NHK高校講座のシリーズ' })
    expect(manual).toHaveTextContent('手動')

    await user.click(within(manager).getByRole('button', { name: '削除' }))
    expect(deletedIds()).toEqual([])
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '削除する' }))

    await waitFor(() => {
      expect(deletedIds()).toEqual([1])
      expect(within(manager).getByText('分類ルールがありません')).toBeInTheDocument()
      expect(manual).not.toHaveTextContent('手動')
    })
  })

  it('録画一覧と同じ localStorage キーでカード表示を保存する', async () => {
    const user = userEvent.setup()
    stubApi(seriesRoutes)
    renderInRouter(<SeriesPage />, { path: '/series' })

    const content = await screen.findByTestId('page-content')
    await within(content).findByRole('link', { name: '単発のシリーズ' })
    await user.click(screen.getByRole('button', { name: 'カード表示' }))
    expect(localStorage.getItem('rokuban:recordings:view')).toBe('card')
  })
})

/**
 * renderSeriesRoute は本物の routeTree で `/series` を描く。URL の条件が
 * `validateSearch`（`parseSeriesSearch`）を通る経路を確かめるため、アドホックな
 * ルートではなく実際のルート定義を使う。棚への GET の URL を記録する。
 */
async function renderSeriesRoute(path: string, shelvesBody: RecordingShelf[] = shelves) {
  const api = stubApi({ ...seriesRoutes, 'GET /api/recording-shelves': shelvesBody })
  const shelvesRequests = () =>
    api.calls.filter((c) => c.url.pathname === '/api/recording-shelves').map((c) => c.url)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = await createLoadedAppRouter([path])
  render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return { router, shelvesRequests }
}

describe('SeriesPage の絞り込み', () => {
  const winter = '/series?genre=7&from=2026-01-01T00%3A00%3A00.000Z&to=2026-04-01T00%3A00%3A00.000Z'

  it('URL の条件を棚の API に渡し、パネルとチップに反映する', async () => {
    const user = userEvent.setup()
    const { shelvesRequests } = await renderSeriesRoute(winter)

    const chips = await screen.findByRole('group', { name: '適用中の条件' })
    expect(within(chips).getByText(/ジャンル: アニメ・特撮/)).toBeInTheDocument()
    expect(within(chips).getByText(/^期間: /)).toBeInTheDocument()
    await waitFor(() => expect(shelvesRequests().length).toBeGreaterThan(0))
    const params = shelvesRequests().at(-1)!.searchParams
    expect(params.getAll('genre')).toEqual(['7'])
    expect(params.get('from')).toBe('2026-01-01T00:00:00.000Z')
    expect(params.get('to')).toBe('2026-04-01T00:00:00.000Z')

    await user.click(screen.getByRole('button', { name: /絞り込み/ }))
    const panel = await screen.findByRole('dialog', { name: '絞り込み' })
    await user.click(within(panel).getByRole('button', { name: 'ジャンル: 1 件' }))
    const genreMenu = await screen.findByRole('dialog', { name: 'ジャンル' })
    expect(within(genreMenu).getByRole('checkbox', { name: 'アニメ・特撮' })).toHaveAttribute('aria-checked', 'true')
  })

  it('ごみ箱・並び順・エンコード状況は URL のパース時点で落とし、API にも渡さない', async () => {
    const { router, shelvesRequests } = await renderSeriesRoute('/series?genre=7&tab=trash&order=asc&encodeState=queued')

    await screen.findByRole('group', { name: '適用中の条件' })
    expect(screen.queryByText(/エンコード: /)).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: '並び順' })).not.toBeInTheDocument()
    expect(router.state.location.search).toEqual({ genre: [7] })
    await waitFor(() => expect(shelvesRequests().length).toBeGreaterThan(0))
    const params = shelvesRequests().at(-1)!.searchParams
    expect([...params.keys()].sort()).toEqual(['genre', 'key'])
  })

  it('チップを外すと URL と API から条件が消える', async () => {
    const user = userEvent.setup()
    const { router, shelvesRequests } = await renderSeriesRoute('/series?genre=7&genre=3')

    const chips = await screen.findByRole('group', { name: '適用中の条件' })
    await user.click(within(chips).getByRole('button', { name: /ジャンル: アニメ・特撮/ }))
    await waitFor(() => expect(router.state.location.search).toEqual({ genre: [3] }))
    await waitFor(() => expect(shelvesRequests().at(-1)!.searchParams.getAll('genre')).toEqual(['3']))
  })

  it('「録画」への切り替えは同じ条件を引き継ぐ', async () => {
    const user = userEvent.setup()
    const { router } = await renderSeriesRoute(winter)

    const toggle = await screen.findByRole('group', { name: '録画とシリーズの表示切替' })
    await user.click(within(toggle).getByRole('link', { name: '録画' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/recordings'))
    expect(router.state.location.search).toEqual({
      genre: [7],
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-04-01T00:00:00.000Z',
    })
  })

  it('録画一覧からの「シリーズ」への切り替えは、棚が受けない次元を落として条件を引き継ぐ', async () => {
    const user = userEvent.setup()
    const { router, shelvesRequests } = await renderSeriesRoute(
      '/recordings?genre=7&site=tokyo&tab=trash&order=asc&encodeState=queued',
    )

    const toggle = await screen.findByRole('group', { name: '録画とシリーズの表示切替' })
    await user.click(within(toggle).getByRole('link', { name: 'シリーズ' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/series'))
    expect(router.state.location.search).toEqual({ genre: [7], site: ['tokyo'] })
    await waitFor(() => expect(shelvesRequests().length).toBeGreaterThan(0))
    expect(shelvesRequests().at(-1)!.searchParams.getAll('site')).toEqual(['tokyo'])
  })

  it('条件があって棚が 0 件なら、条件に一致しない旨を出す', async () => {
    await renderSeriesRoute(winter, [])

    expect(await screen.findByText('条件に一致するシリーズがありません')).toBeInTheDocument()
  })
})
