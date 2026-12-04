import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { requireValue } from '@/test/require-value'

import type { ApiRequest } from '@/test/api-stub'
import { stubApi } from '@/test/api-stub'
import {
  allPrograms,
  deferred,
  pinnedNow,
  programAtAbsolute,
  programRoutes,
  programsRoutes,
  renderPage,
  stubMatchMedia,
} from '@/test/programs-page'

/**
 * 日付の解釈と offset の判定は `lib/programs-search.test.ts` で局所に検査する。
 * ここでは実ルートを通した URL・history・API 窓・画面状態の配線を検査し、戻る操作、
 * 時刻境界、遅延応答の完了を残す。URL 状態は `day`・`at` と、容量バッジからの導線
 * （`view=grid&at=…`）と組になる `view` を扱う。表示形式そのものの検査は
 * `programs.test.tsx` に残す。
 */

beforeAll(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.setSystemTime(pinnedNow)
})

afterEach(() => {
  vi.setSystemTime(pinnedNow)
  Reflect.deleteProperty(window, 'matchMedia')
  localStorage.clear()
})

afterAll(() => vi.useRealTimers())

describe('ProgramsPage の選択日の URL 化', () => {
  const dayTwoOriginMs = new Date('2026-08-16T00:00:00+09:00').getTime()
  const dayTwoProgram = programAtAbsolute(
    401,
    1024,
    dayTwoOriginMs + 3_600_000,
    'URL で選んだ日の番組',
  )

  it('/programs?day=2026-08-16 で選択日と取得窓を復元する', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    await renderPage('/programs?day=2026-08-16')

    expect(await screen.findByText('URL で選んだ日の番組')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()

    const dayGroup = screen.getByRole('group', { name: '日付' })
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
  })

  it('DayStrip の選択を URL に replace し、今日へ戻すと day を省略する', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    const { router } = await renderPage('/programs?service=3273601024')

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    const initialHistoryLength = router.history.length
    const dayGroup = screen.getByRole('group', { name: '日付' })

    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[2]))
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-16')
      expect(router.state.location.search.service).toEqual([3273601024])
    })
    expect(await screen.findByText('URL で選んだ日の番組')).toBeInTheDocument()
    expect(router.history.length).toBe(initialHistoryLength)

    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[0]))
    await waitFor(() => {
      expect(router.state.location.search.day).toBeUndefined()
      expect(router.state.location.search.service).toEqual([3273601024])
    })
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(router.history.length).toBe(initialHistoryLength)
  })

  it('選んだ明日は 0 時を越えても同じ暦日を指す', async () => {
    const beforeMidnight = new Date(2026, 7, 14, 23, 59, 55, 0)
    const midnight = new Date(2026, 7, 15, 0, 0, 0, 0)
    vi.setSystemTime(beforeMidnight)
    stubMatchMedia(true)
    const tomorrowProgram = programAtAbsolute(
      9_999,
      1024,
      midnight.getTime() + 3_600_000,
      '明日の番組',
    )
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, tomorrowProgram]),
    })
    const { router } = await renderPage('/programs?view=grid')
    try {
      await screen.findByTestId('program-grid')
      const dayGroup = screen.getByRole('group', { name: '日付' })
      await userEvent.click(within(dayGroup).getByRole('button', { name: /^8月15日/ }))
      await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-15'))
      expect(dayGroup.querySelector('button[aria-current="date"]')?.getAttribute('aria-label'))
        .toMatch(/^8月15日/)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(midnight.getTime() - beforeMidnight.getTime())
      })

      // 選択日は offset=0 に読み替わる。相対 offset を 1 のまま持つ実装だと
      // 8 月 16 日へ進み、DayStrip の現在日がずれる。
      expect(dayGroup.querySelector('button[aria-current="date"]')?.getAttribute('aria-label'))
        .toMatch(/^8月15日/)
      expect(router.state.location.search.day).toBe('2026-08-15')

      const starts = calls
        .map((call) => call.url)
        .filter((url) => url.pathname === '/api/sites/default/programs')
        .map((url) => url.searchParams.get('start'))
      expect(starts).toContain(new Date(2026, 7, 15, 0, 0, 0, 0).toISOString())
      expect(starts).not.toContain(new Date(2026, 7, 16, 0, 0, 0, 0).toISOString())
    } finally {
      vi.setSystemTime(pinnedNow)
    }
  })

  it('day と at が矛盾するときは at の日を表示し、どちらも URL から消さない', async () => {
    const at = dayTwoOriginMs + 3_600_000
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    const { router } = await renderPage(`/programs?day=2026-08-15&at=${at}`)

    expect(await screen.findByText('URL で選んだ日の番組')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()

    const dayGroup = screen.getByRole('group', { name: '日付' })
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
    expect(router.state.location.search.day).toBe('2026-08-15')
    expect(router.state.location.search.at).toBe(at)
  })

  it('同じルートで戻る・進むと、ジャンプ先と取得窓が URL の day に追従する', async () => {
    const aheadOne = programAtAbsolute(501, 1024, new Date('2026-08-15T01:00:00+09:00').getTime(), '1日後の番組')
    const aheadTwo = programAtAbsolute(502, 1024, new Date('2026-08-16T01:00:00+09:00').getTime(), '2日後の番組')
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, aheadOne, aheadTwo]),
    })
    const { router } = await renderPage('/programs?day=2026-08-15')
    const dayGroup = await screen.findByRole('group', { name: '日付' })

    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date'),
    )

    await act(async () => {
      await router.navigate({ to: '/programs', search: { day: '2026-08-16' } })
    })
    expect(await screen.findByText('2日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )

    act(() => router.history.back())
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-15'))
    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date'),
    )

    act(() => router.history.forward())
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-16'))
    expect(await screen.findByText('2日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )

    expect(
      calls
        .map((call) => call.url)
        .filter((url) => url.pathname === '/api/sites/default/programs')
        .map((url) => url.searchParams.get('start')),
    ).toContain('2026-08-15T15:00:00.000Z')
  })

  it('未取得の日へ遷移した直後、新しい日の応答を待つ間もハイライトはジャンプ先', async () => {
    const aheadOne = programAtAbsolute(501, 1024, new Date('2026-08-15T01:00:00+09:00').getTime(), '1日後の番組')
    const aheadTwo = programAtAbsolute(502, 1024, new Date('2026-08-16T01:00:00+09:00').getTime(), '2日後の番組')
    const original = programRoutes([...allPrograms, aheadOne, aheadTwo])[
      'GET /api/sites/default/programs'
    ]
    const twoDaysStart = '2026-08-15T15:00:00.000Z'
    const gate = deferred<void>()
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/sites/default/programs': async (request: ApiRequest) => {
        if (request.url.searchParams.get('start') === twoDaysStart) await gate.promise
        return original(request)
      },
    })
    const { router } = await renderPage('/programs?day=2026-08-15')
    const dayGroup = await screen.findByRole('group', { name: '日付' })

    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date'),
    )

    await act(async () => {
      await router.navigate({ to: '/programs', search: { day: '2026-08-16' } })
    })
    // 2 日後の一覧要求は保留中。要求が出たことを確かめてから、待つ間の表示を見る
    await waitFor(() =>
      expect(
        calls
          .map((call) => call.url)
          .filter((url) => url.pathname === '/api/sites/default/programs')
          .map((url) => url.searchParams.get('start')),
      ).toContain(twoDaysStart),
    )
    expect(screen.getByText('1日後の番組')).toBeInTheDocument()
    expect(screen.queryByText('2日後の番組')).not.toBeInTheDocument()
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')

    gate.resolve()
    expect(await screen.findByText('2日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )
  })
})

describe('ProgramsPage の日付ジャンプ（先頭の窓に重なる前日の番組を出さない。3 回目の修正）', () => {
  it('ジャンプ先の窓と重なって返ってきた前日の番組をリストの先頭に出さず、ハイライトもジャンプ先の日のまま', async () => {
    // offset 1 ではなく 2（明後日）にする: `allPrograms` の固定オフセットとの
    // 窓の重なりを実行時刻によらず避けるため。
    const targetOriginMs = new Date('2026-08-16T00:00:00+09:00').getTime()
    // API は問い合わせた時間窓に重なる番組を返す。この番組は前日 23:30 開始・
    // ジャンプ先 0:30 終了で、ジャンプ直後の最初の窓（明後日 0 時〜6 時）にも
    // 重なって返ってくる --- 実機で踏んだ不具合そのものの構図。
    const overlapping = programAtAbsolute(
      210,
      1024,
      targetOriginMs - 1_800_000,
      '前日からの重なり番組',
    )
    // 区別のため、実際にジャンプ先の日に始まる番組も置く
    const insideWindow = programAtAbsolute(211, 1024, targetOriginMs + 1_800_000, '窓内の番組')
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, overlapping, insideWindow]),
    })
    await renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[2])) // offset 2 = 明後日

    // 重なり番組は出ない。窓内の番組は出る
    expect(await screen.findByText('窓内の番組')).toBeInTheDocument()
    expect(screen.queryByText('前日からの重なり番組')).not.toBeInTheDocument()

    // ハイライトはジャンプ先の日のまま（重なり番組の日である前日にずれない）
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )
  })
})

/**
 * 容量不足バッジ（`components/capacity-shortfall-badge.tsx`）からの導線
 * （issue #233 M6-5）。バッジは番組表ルートに `?view=grid&at=<epoch ms>` を
 * 積んでリンクする（`view` の URL 化は issue #437。以前は `at` だけを積み、
 * `lg` 以上かどうかを `useMediaQuery` から推論してグリッドへ自動切替していたが、
 * `view` を URL に持つようになったのでバッジ自身が明示する）。
 *
 * グリッドの実際のスクロール位置（px）・初回フレームの出し分け（`matchMedia` の
 * 同期初期化を含む）は jsdom で測れないので e2e の担当（`web/e2e/`）。
 * ここで見るのは jsdom でも判定できる部分だけ --- (1) `lg` 未満では `view=grid`
 * があってもグリッドを出さず、「その時刻が属する日」への日付ジャンプに
 * フォールバックすること、(2) `lg` 以上では `view=grid` どおりグリッド表示に
 * なること、(3) `at` だけで `view=grid` が無ければ `lg` 以上でもグリッドに
 * ならないこと（推論をやめたことの回帰確認）、(4) グリッドからユーザーが
 * 手動でリストへ戻すと URL の `view` も `list` に更新され、画面幅の再評価
 * （resize）だけでは戻らないこと。
 */
describe('ProgramsPage の at パラメータ（容量バッジからの導線。issue #233 M6-5）', () => {
  // dayOffset 2（明後日）に属する時刻。他の日付ジャンプテストと同じ理由で
  // offset 1 ではなく 2 を使う（allPrograms の固定オフセットとの窓の重なりを
  // 避ける）。この時刻を覆う番組を明示的に置く --- 置かないと day 2 の窓が
  // 空になり、「グリッドが出る/出ない」ではなく「空状態が出る」で判定が
  // 潰れてしまう（グリッド・リストのどちらも `programs.length === 0` で同じ
  // EmptyState に落ちるため、`program-grid` の testid の有無まで見分けられない）。
  const targetMs = new Date('2026-08-16T03:00:00+09:00').getTime()
  const dayTwoProgram = programAtAbsolute(220, 1024, targetMs, '容量バッジ導線の番組')

  it('lg 未満では、view=grid があってもグリッドを出さずに at が属する日へ日付ジャンプする', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    stubMatchMedia(false)
    await renderPage(`/programs?view=grid&at=${targetMs}`)

    // 「ニュース7」（今日の番組）ではなく、day 2 の番組が出る ---
    // 日付ジャンプが実際に効いていることの証拠（効いていなければ今日のまま
    // 「ニュース7」が出続け、この見つけ方は失敗する）
    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()
    // グリッドは lg 未満では出ない（表示形式の切り替えごと存在しない）
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()

    const dayGroup = screen.getByRole('group', { name: '日付' })
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
  })

  it('view=grid が URL にあれば、lg 以上ではグリッド表示になる', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    stubMatchMedia(true)
    await renderPage(`/programs?view=grid&at=${targetMs}`)

    // `at` の有無や画面幅からの推論を経由せず `view=grid` がそのままグリッドに
    // なる（何レンダー目でマウントされるかは jsdom では測れないので e2e の担当）。
    // グリッドの中に day 2 の番組が実際に見えることまで確認する ---
    // 単に testid が存在するだけでは「軸が day 2 に合っている」保証にならない
    // （軸がずれていても `programs.length` が非 0 なら testid 自体は出る）。
    await screen.findByTestId('program-grid')
    expect(screen.getByText('容量バッジ導線の番組')).toBeInTheDocument()

    const dayGroup = screen.getByRole('group', { name: '日付' })
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
  })

  it('at だけでは（view=grid が無ければ）lg 以上でもグリッドにならない', async () => {
    // `view` を URL に持つ（issue #437）ので `at` の存在からグリッド表示を
    // 推論することはしない。`at` 単独ではリストのまま。
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    stubMatchMedia(true)
    await renderPage(`/programs?at=${targetMs}`)

    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()
  })

  it('グリッドからユーザーがリストへ戻すと URL の view も更新され、画面幅の再評価だけではグリッドに戻らない', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    const media = stubMatchMedia(true)
    const { router } = await renderPage(`/programs?view=grid&at=${targetMs}`)

    await screen.findByTestId('program-grid')

    // ユーザーが手動でリストへ戻す（URL の `view` が `list` に replace される）
    await userEvent.click(screen.getByRole('button', { name: 'リスト' }))
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()

    // トグルが実際に URL を書き換えていることを見る --- グリッドの不在だけでは
    // component state に戻すだけの実装（URL を一切書かない）でも通ってしまう
    // （実測。ローカル state 変異で 898/898 全通過した）。
    await waitFor(() => {
      expect(router.state.location.search.view).toBe('list')
    })
    // history を汚さない（replace）。ピッカーの絞り込み更新と同じ規律
    expect(router.history.length).toBe(1)

    // 画面幅が狭くなって（他の画面遷移や resize で）また広くなっても、
    // URL の `view` は `list` のままなのでグリッドへ戻されない --- 推論を挟まず
    // URL だけで表示形式が決まるようになったので、専用の ref はもう要らない
    media.set(false)
    media.set(true)
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()
  })

  // レビュー nit 4: 素朴に「at を 1 回使ったら URL から navigate で消す」実装を
  // 試したところ、`navigate` の非同期解決がグリッドの初回スクロール確定より
  // 先に終わってしまい、肝心のスクロールが「今」にしか効かなくなる退行を
  // e2e（`web/e2e/badge-links.mjs` の②）で検出した。代わりに `scrollToMs` を
  // `dayOffset === atDayOffset` で条件付ける方式にしたので、at は URL に残る
  // （消費・削除しない）。ここで確認できるのは「別の日を選べば実際にその日へ
  // 切り替わる」こと（= at が現在地を固定してしまわないこと）まで --- 「今日へ
  // 戻したときに now へスクロールし直す」というスクロール位置そのものの主張は
  // jsdom では測れないため e2e の担当。
  it('at がある状態でも別の日を選べば、その日の内容に切り替わる（at が現在地を固定しない）', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    stubMatchMedia(true)
    const { router } = await renderPage(`/programs?view=grid&at=${targetMs}`)

    await screen.findByTestId('program-grid')
    expect(screen.getByText('容量バッジ導線の番組')).toBeInTheDocument()

    // 「今日」（offset 0）を選び直す
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[0]))

    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[0]).toHaveAttribute('aria-current', 'date'),
    )
    // 今日を選んだので at と day の両方が URL から消える
    expect(router.state.location.search.at).toBeUndefined()
    expect(router.state.location.search.day).toBeUndefined()
    // day 2 専用の番組はもう見えない（軸が実際に today へ切り替わった証拠）
    expect(screen.queryByText('容量バッジ導線の番組')).not.toBeInTheDocument()
  })

  // レビューの must-fix 1（実測: 実ブラウザ・jsdom の両方で `/?at=1e30` 等が
  // "Something went wrong!" になった）の回帰テスト。`parseAt`
  // （lib/programs-search.ts）が Date の time value の定義域外を落とすので、
  // ここまで来る `at` は既に安全なはずだが、実際にページ全体を描いて
  // エラー境界（TanStack Router の既定のエラーコンポーネント）に落ちて
  // いないことまで確認する --- 単体関数のテストだけでは「呼び出し側で
  // 本当に守られているか」までは分からない。
  it('Date の time value の定義域を超える at を踏んでもエラー境界に落ちない（壊れたリンクでも画面は開く）', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    await renderPage('/programs?at=1e30')

    // 通常表示（「今日」のまま）に落ちる。エラー境界の文言が出ていないこと
    // まで見る（`document.body.textContent` に "Something went wrong" を
    // 含めば実測どおりの回帰）
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/Something went wrong/)

    const dayGroup = screen.getByRole('group', { name: '日付' })
    // at が落とされているので、日付ジャンプは起きず「今日」のまま
    expect(within(dayGroup).getAllByRole('button')[0]).toHaveAttribute('aria-current', 'date')
  })

  it('日付ストリップで at の日と別の日を選ぶと、day を書き換えて at を URL から消す', async () => {
    const aheadOne = programAtAbsolute(221, 1024, new Date('2026-08-15T01:00:00+09:00').getTime(), '1日後の番組')
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, aheadOne, dayTwoProgram]),
    })
    const { router } = await renderPage(`/programs?day=2026-08-17&at=${targetMs}`)

    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )

    const historyLength = router.history.length
    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[1]))
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-15')
      expect(router.state.location.search.at).toBeUndefined()
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date')
    })
    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
    // 履歴を積まない（同じ entry を書き換える）
    expect(router.history.length).toBe(historyLength)

    // 別の entry として、at と day が競合する URL を積む。at の日（2 日後）が勝つ
    await act(async () => {
      await router.navigate({ to: '/programs', search: { day: '2026-08-18', at: targetMs } })
    })
    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )

    act(() => router.history.back())
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-15')
      expect(router.state.location.search.at).toBeUndefined()
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date')
    })
    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
  })

  it('at の日を選んだときは at を URL に残す', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    const { router } = await renderPage(`/programs?at=${targetMs}`)

    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[2]))
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-16')
      expect(router.state.location.search.at).toBe(targetMs)
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
    })
  })

  it('今日の at は URL の競合する未来 day より優先する', async () => {
    const atToday = new Date('2026-08-14T14:00:00+09:00').getTime()
    const { calls } = stubApi(programsRoutes)
    const { router } = await renderPage(`/programs?day=2026-08-17&at=${atToday}`)

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[0]).toHaveAttribute('aria-current', 'date'),
    )
    expect(router.state.location.search.day).toBe('2026-08-17')
    expect(router.state.location.search.at).toBe(atToday)

    const starts = calls
      .map((call) => call.url)
      .filter((url) => url.pathname === '/api/sites/default/programs')
      .map((url) => url.searchParams.get('start'))
    expect(starts).toContain('2026-08-14T03:00:00.000Z')
    expect(starts).not.toContain('2026-08-16T15:00:00.000Z')
  })
})

/**
 * 深夜（JST 23 時台）に「今日」の起点 + 1 時間が暦日をまたぐことを実挙動
 * として固定する（issue #274）。
 *
 * `dayOrigin(0)`（`lib/day-offset.ts`）は「今日」の窓の起点を **now を時刻境界
 * （0 時ではない）に切り捨てた時刻**にする。現地 23 時台だとその起点 + 1 時間
 * （最初に見える番組の時刻）が暦日としては翌日になり、`ProgramList` が
 * スクロール位置から導く「いま見ている日」（`onVisibleDayChange`
 * → `programs.tsx` の `visibleDay` → `DayStrip` の `current`）が 1（明日）に
 * なる。時刻を 23:13 JST に固定して実測したところ、`aria-current="date"` は
 * 消えるのではなく **「今日」ではなく「翌日」のセルに付く**
 * （`dayButtons[0]` は null、`dayButtons[1]` が `"date"`）。これは狙った仕様
 * ではなく、`dayOrigin` が窓の連続性のために意図的に時刻境界を使うことの
 * 副作用として今後も起き続ける実挙動なので、偶然 23 時台に実行したときにだけ
 * 観測される状態から、恒久的な判定に変える。
 *
 * 「23 時台」はテストプロセスのローカルタイムゾーン（`vite.config.ts` の
 * `test.env.TZ` で `Asia/Tokyo` に固定済み）に対しての現地時刻なので、ここでは
 * `vi.setSystemTime` で瞬間を JST 23:13 に固定するだけでよい。
 */
describe('ProgramsPage の日付ハイライト（深夜、起点 + 1 時間の暦日またぎ）', () => {
  afterEach(() => {
    // 他のテストへ影響しないよう、ファイル全体で固定した昼間の瞬間へ戻す
    vi.setSystemTime(pinnedNow)
  })

  it('JST 23 時台では「いま見ている日」が翌日になり、今日のセルではなく翌日のセルに aria-current が付く', async () => {
    vi.setSystemTime(new Date('2026-08-14T23:13:00+09:00'))
    const nightOrigin = new Date()
    nightOrigin.setMinutes(0, 0, 0)
    // dayOrigin(0) と同じ切り捨て（時刻境界）で起点を作り、+1 時間の番組を置く
    // ---「最初の窓（6 時間）にも入る直近の番組」という allPrograms の soon と
    // 同じ役目。ここでは実行時刻に依存させず 23:13 JST に固定して置く。
    const nightSoon = programAtAbsolute(
      301,
      1024,
      nightOrigin.getTime() + 3_600_000,
      '深夜またぎの番組',
    )
    stubApi({
      ...programsRoutes,
      ...programRoutes([nightSoon]),
    })
    await renderPage()

    expect(await screen.findByText('深夜またぎの番組')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    const dayButtons = within(dayGroup).getAllByRole('button')

    // 「いま見ている日」の導出（スクロール位置ベース）が確定するまで待ってから見る
    await waitFor(() => expect(dayButtons[1]).toHaveAttribute('aria-current', 'date'))
    expect(dayButtons[0]).not.toHaveAttribute('aria-current')
  })
})
