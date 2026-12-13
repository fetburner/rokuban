import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { requireValue } from '@/test/require-value'

import type { CapacityOverage, Program, Reservation, Service } from '@/api/generated'
import {
  addKeyword,
  invalidRegexMessage,
  jsonResponse,
  news,
  openSearchDetails,
  origin,
  program,
  renderPage,
  ruleFixture,
  stubApi,
  waitForServiceChip,
} from '@/test/search-page'

function reservation(
  programId: number,
  site = 'default',
  source: Reservation['source'] = 'manual',
): Reservation {
  const startAt = new Date(origin + programId * 3_600_000).toISOString()
  return {
    site,
    programId,
    source,
    state: 'active',
    title: `予約 ${programId}`,
    serviceName: 'NHK総合',
    channelType: 'GR',
    startAt,
    durationMs: 1_800_000,
    createdAt: new Date(origin).toISOString(),
    updatedAt: new Date(origin).toISOString(),
    skip: false,
    series: null,
  }
}

/**
 * 検索結果の予約列は `ProgramRow` の開閉規則に従う。ユニットテストでは CSS の幅を
 * 測れないが、実ブラウザと同じく行を展開してから予約列の操作を行う。
 */
async function expandProgramRow(row: HTMLElement) {
  const toggle = row.querySelector('button[aria-expanded]')
  if (!(toggle instanceof HTMLButtonElement)) throw new Error('番組行の展開ボタンが見つからない')
  await userEvent.click(toggle)
  await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
}

describe('SearchPage', () => {
  it('検索画面では復元した詳細条件も初期は閉じ、要約から開いて編集できる', async () => {
    const condition = {
      textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }],
      genres: [0],
      services: [{ networkId: 32736, serviceId: 1024 }],
    }
    const { searchBodies } = stubApi()
    renderPage([`/search?cond=${encodeURIComponent(JSON.stringify(condition))}`])

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    // アクセシブル名は可視テキストと同じで件数を含む（issue #685 のレビュー
    // 指摘: WCAG 2.5.3 Label in Name。アクセシブル名専用の別文言は持たない）。
    const toggle = screen.getByRole('button', { name: '詳細条件を表示（2件）' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('設定中の詳細条件: 2件')).toBeInTheDocument()
    expect(screen.getByText('ジャンル: ニュース・報道')).toBeInTheDocument()
    expect(await screen.findByText('チャンネル: NHK総合')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'ジャンル' })).not.toBeInTheDocument()

    await userEvent.click(toggle)
    expect(screen.getByRole('group', { name: 'ジャンル' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'NHK総合' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '詳細条件を閉じる' }))
    expect(screen.getByRole('button', { name: '詳細条件を表示（2件）' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )

    await userEvent.click(screen.getByRole('button', { name: 'ジャンルの条件を解除' }))
    expect(screen.getByText('設定中の詳細条件: 1件')).toBeInTheDocument()
    expect(screen.queryByText('ジャンル: ニュース・報道')).not.toBeInTheDocument()
    // 要約から解除しても自動検索はせず、主操作を押した時だけ下書きを反映する。
    expect(searchBodies).toHaveLength(1)
  })

  it('localStorage から復元した詳細条件も初期は閉じている', async () => {
    localStorage.setItem(
      'rokuban:search:last',
      JSON.stringify({ genres: [3], services: [{ networkId: 32736, serviceId: 1024 }] }),
    )
    stubApi()
    renderPage()

    expect(await screen.findByRole('button', { name: '詳細条件を表示（2件）' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(screen.getByText('設定中の詳細条件: 2件')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'チャンネル' })).not.toBeInTheDocument()
  })

  it('閉じた詳細条件の検証エラーがあると自動で展開する', async () => {
    const condition = {
      times: [{ weekdays: 0, startSec: 0, endSec: 0 }],
    }
    stubApi()
    renderPage([`/search?cond=${encodeURIComponent(JSON.stringify(condition))}`])

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '時間帯には曜日を 1 つ以上選んでください',
    )
    expect(screen.getByRole('button', { name: '詳細条件を閉じる' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    expect(screen.getByRole('group', { name: '時間帯 1 の曜日' })).toBeInTheDocument()
  })

  /**
   * issue #685 のレビュー指摘: `draftError` の第 1 分岐（テキスト条件の値が
   * 空）は `TextMatchFields` --- `ConditionFields` の折りたたみの**外**にある
   * 節 --- のエラーなので、これだけを理由に詳細条件（折りたたみの中）を開くのは
   * 「エラーの起きた欄が見える位置へ開く」という自動展開の目的と噛み合わない。
   *
   * 1 行目に値を入れてから「条件を追加」を押すと 2 行目が空のまま増え、
   * `draftError` はテキスト条件のエラーを返す（`draftCollapsedError` は
   * これを理由に含めない）。詳細条件は閉じたままであること。
   */
  it('折りたたみの外（テキスト条件）のエラーでは自動展開しない', async () => {
    stubApi()
    renderPage()

    await addKeyword('ニュース')
    expect(screen.getByRole('button', { name: '詳細条件を表示' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )

    await userEvent.click(screen.getByRole('button', { name: '条件を追加' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'テキスト条件の値を入力してください',
    )
    expect(screen.getByRole('button', { name: '詳細条件を表示' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
  })

  /**
   * 折りたたみの中（時間帯）のエラーは従来どおり自動展開する。**テキスト条件を
   * 空にしない**（値を入れておく） --- 空だと `draftError` はテキスト条件の
   * エラーを優先して返し（早期 return の連鎖）、時間帯のエラーがマスクされる
   * ため、この状況では「テキスト条件が原因で開いていないだけ」と区別が付かず、
   * 折りたたみの中のエラーを正しく検出できているかを主張できない。
   */
  it('折りたたみの中（時間帯の曜日）のエラーでは自動展開する（テキスト条件は空でない）', async () => {
    const condition = {
      textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }],
      times: [{ weekdays: 0, startSec: 0, endSec: 0 }],
    }
    stubApi()
    renderPage([`/search?cond=${encodeURIComponent(JSON.stringify(condition))}`])

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '時間帯には曜日を 1 つ以上選んでください',
    )
    expect(screen.getByRole('button', { name: '詳細条件を閉じる' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    expect(screen.getByRole('group', { name: '時間帯 1 の曜日' })).toBeInTheDocument()
  })

  /**
   * `openSearchDetails`（上の helper）は既に開いていれば何もしない冪等ガードの
   * はずだった。閉じた名前（`詳細条件を表示`）だけで `findByRole` していたため、
   * 既に開いている状態では見つからずタイムアウトしていた（レビュー指摘）。
   * 2 回連続で呼んでも 1 回目で開いたまま変わらないことを確認する。
   */
  it('openSearchDetails は既に開いていれば何もしない（冪等）', async () => {
    stubApi()
    renderPage()

    await openSearchDetails()
    expect(screen.getByRole('button', { name: '詳細条件を閉じる' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    await openSearchDetails()
    expect(screen.getByRole('button', { name: '詳細条件を閉じる' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
  })

  it('site レジストリ取得中は検索を無効化して理由を表示する', async () => {
    stubApi({ holdSites: true })
    renderPage()

    expect(await screen.findByText('サイト一覧を取得中…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '検索' })).toBeDisabled()
  })

  it('site レジストリ失敗を表示し、再試行後に検索可能になる', async () => {
    stubApi({ sitesFailures: 1 })
    renderPage()

    expect(await screen.findByText('サイト一覧の取得に失敗しました')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '検索' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: '再試行' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '検索' })).toBeEnabled())
  })

  it('site レジストリが空配列に解決したとき、失敗と同じ扱いで検索を無効化する（レビュー指摘）', async () => {
    // `GET /api/sites` 自体は 200 で解決するが本文が `[]`。`registryPending` /
    // `registryError` のどちらも false になるが、空配列を利用可能なレジストリと
    // 扱ってしまうと検索対象サイトが存在しないため、検索を無効化する。
    stubApi({ sites: [] })
    renderPage()

    expect(await screen.findByText('サイト一覧の取得に失敗しました')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '検索' })).toBeDisabled()
  })

  /**
   * issue #305: 初画面で「条件を追加」を押さなくてもテキスト条件が打てて、
   * その入力欄がサービスのチップ列より DOM 順で前に来ることを確認する。
   *
   * `addKeyword`（上の helper）は「条件を追加」を押してから打つ経路なので、
   * ここでは意図的に使わず `screen.getByLabelText` で直接見つけて打つ ---
   * それ自体がこのテストの主張（「条件を追加」を経由しなくても届く）になる。
   */
  it('「条件を追加」を押さなくてもテキスト条件が打て、サービスチップより前に来る', async () => {
    const { searchBodies } = stubApi()
    renderPage()

    const serviceChip = await waitForServiceChip()
    // 「条件を追加」を押さずに、常時出ているはずの 1 行目を直接見つけて打つ。
    const textInput = screen.getByLabelText('テキスト条件 1 の値')

    // DOM 順でテキスト条件がサービスチップより前に来る（この画面は縦に
    // 積むだけのレイアウトなので、DOM 順がそのまま見た目の上下関係になる。
    // 実レイアウトでの可視性・重なりは jsdom では測れないため、その部分は
    // web/e2e/search-mobile.mjs が担う）。
    expect(
      textInput.compareDocumentPosition(serviceChip) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)

    await userEvent.type(textInput, 'ニュース')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(searchBodies).toEqual([
      { textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }] },
    ])
  })

  /**
   * issue #1232 の判断: 主操作は条件を見た後に使えるよう、条件の後ろへ流れの中で置く。
   * 座標ではなく DOM 順なので jsdom で位置を固定し、将来の refactor で条件より前に
   * 戻ることを CI で検出する。
   */
  it('主操作（検索）は条件の先頭セクション（テキスト条件）より DOM 順で後にある', async () => {
    stubApi()
    renderPage()

    const searchButton = await screen.findByRole('button', { name: '検索' })
    const firstSectionHeading = screen.getByRole('heading', { name: 'テキスト条件' })

    expect(
      firstSectionHeading.compareDocumentPosition(searchButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)
  })

  /**
   * issue #309: 検索モバイルの読み込み CLS が要改善域だった。サービス一覧の
   * 取得は非同期（「読み込み中…」からチップの複数行へ描画が入れ替わる）だが、
   * チャンネル種別・ジャンル・時間帯・放送時間などの他の節は同期的に描かれる。
   * サービスがチャンネル種別等より DOM 順で前にあると、サービスの高さが変わる
   * たびに既に描画済みの後続の節を下へ押す（Layout Instability API が捉える
   * シフト）。`<ConditionFields>` の並びをサービスが最後になるよう変えたので、
   * それを固定する --- jsdom は実際のシフト量を測れないので、判定は DOM 順の
   * 主張だけに留める（実測は `web/e2e/cls.mjs`）。
   *
   * **比較相手は同期節の最初（`チャンネル種別`）と最後（`期間`）の両方**。
   * `放送時間` だけと比べると、`ScalarFields` の中（無料放送 → 放送時間 →
   * 期間）に `ServiceFields` が差し込まれる「半端に戻る」変異を素通りさせる
   * （その変異を実際に作って、`放送時間` との比較は通るのに `期間` との比較が
   * AssertionError で落ちることを確認した）。
   */
  it('サービスのチップ列は同期的に描かれる節（チャンネル種別 … 期間）より DOM 順で後にある（issue #309）', async () => {
    stubApi()
    renderPage()

    await openSearchDetails()
    const serviceGroup = await screen.findByRole('group', { name: 'チャンネル' })
    // 同期節の最初と最後。サービスはこの両方より後ろでなければならない。
    const channelTypeHeading = screen.getByRole('heading', { name: 'チャンネル種別' })
    const periodHeading = screen.getByRole('heading', { name: '期間' })

    expect(
      channelTypeHeading.compareDocumentPosition(serviceGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)
    expect(
      periodHeading.compareDocumentPosition(serviceGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)
  })

  /**
   * レビュー指摘（issue #305 の差し戻し）: 主操作を上に出しただけでは「押した
   * 結果」（値札・件数・結果）が縦カラムの末尾に残り、390px では押しても折り目の
   * 中で何も変わらない（実測: クリック後も `scrollY = 0`、件数行は折り目の 335px
   * 下）。送信の決着時に結果の先頭へスクロールとフォーカスを移して対にする。
   *
   * **jsdom はスクロール位置を測れない**（`scrollIntoView` はスタブ。
   * test/setup.ts）。ここで固定するのは「呼ばれる相手が結果セクションであること」
   * と「フォーカスが移ること」だけで、実際に折り目の中に入るかは
   * `web/e2e/search-mobile.mjs` の④が実ブラウザで測る。
   */
  it('検索の決着時に結果セクションへスクロールとフォーカスを移す', async () => {
    stubApi()
    const scrolled: Element[] = []
    const spy = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(function (this: Element) {
        scrolled.push(this)
      })

    try {
      renderPage()
      await waitForServiceChip()

      const results = screen.getByRole('region', { name: '検索結果' })
      // 描画だけでは動かさない（押していないのにスクロールが起きるのは別の欠陥）
      expect(scrolled).toEqual([])

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()

      expect(scrolled).toEqual([results])
      expect(results).toHaveFocus()
    } finally {
      spy.mockRestore()
    }
  })

  /**
   * 上の裏側（両方向）: `?ruleId=N` で開いたときの自動検索では移さない。
   * ユーザーが押していない検索で飛ばすと、ページを開いた瞬間に条件フォームが
   * 画面外へ出る。
   */
  it('?ruleId の自動検索では結果セクションへ移さない', async () => {
    stubApi({ rules: [ruleFixture] })
    const scrolled: Element[] = []
    const spy = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(function (this: Element) {
        scrolled.push(this)
      })

    try {
      renderPage(['/search?ruleId=7'])

      // 自動検索が済んだ（結果が出ている）状態まで待ってから見る。待たずに
      // 見ると「まだ検索が解決していない」だけで通る空虚な成功になる。
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()

      expect(scrolled).toEqual([])
      expect(screen.getByRole('region', { name: '検索結果' })).not.toHaveFocus()
    } finally {
      spy.mockRestore()
    }
  })

  /**
   * レビュー指摘（issue #305 の差し戻し）: 見かけ上の 1 行目は実体が無い間、
   * 「条件を追加」ボタンも削除（X）ボタンも出さない。実体の無い行に対して
   * これらを出すと、押しても・消しても何も起きない死んだコントロールになる。
   */
  it('テキスト条件が空の間は「条件を追加」も削除（X）も出さない', async () => {
    stubApi()
    renderPage()

    await waitForServiceChip()

    expect(screen.queryByRole('button', { name: '条件を追加' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'テキスト条件 1 を削除' }),
    ).not.toBeInTheDocument()
    // 触れないままなら「指定なし」になる、という意味を文言で示す
    // （「時間帯」節が空のときに出す文言と同じ形。`ConditionFields` は
    // ルール画面も使うので画面固有の動詞を入れない ---
    // rules.test.tsx「ルール作成フォームでも…」が同じ文言を固定している）
    expect(screen.getByText('指定なし（すべての番組が対象）')).toBeInTheDocument()

    await userEvent.type(screen.getByLabelText('テキスト条件 1 の値'), 'ニュース')
    expect(screen.queryByText('指定なし（すべての番組が対象）')).not.toBeInTheDocument()
  })

  it('1 行目に入力すると実体化し、「条件を追加」で 2 行目が増える', async () => {
    stubApi()
    renderPage()

    await waitForServiceChip()

    // 実体化前: 見かけ上の行は 1 本、削除ボタンは無い
    expect(screen.getAllByLabelText(/^テキスト条件 \d+ の値$/)).toHaveLength(1)
    expect(
      screen.queryByRole('button', { name: 'テキスト条件 1 を削除' }),
    ).not.toBeInTheDocument()

    await userEvent.type(screen.getByLabelText('テキスト条件 1 の値'), 'ニュース')

    // 実体化後: 削除ボタンが現れ、「条件を追加」も現れる
    expect(
      await screen.findByRole('button', { name: 'テキスト条件 1 を削除' }),
    ).toBeInTheDocument()
    const addButton = await screen.findByRole('button', { name: '条件を追加' })
    expect(screen.getAllByLabelText(/^テキスト条件 \d+ の値$/)).toHaveLength(1)

    await userEvent.click(addButton)

    // 実際に行が増える（この分岐を `false` に固定しても全テスト green だった
    // ---レビュー指摘 --- ので、行数をリテラルで固定する）
    expect(screen.getAllByLabelText(/^テキスト条件 \d+ の値$/)).toHaveLength(2)
    expect(screen.getByLabelText('テキスト条件 2 の値')).toHaveValue('')
  })

  it('1 行目の値を全消しすると未実体化に戻り、検索できる', async () => {
    stubApi()
    const user = userEvent.setup()
    renderPage()

    await waitForServiceChip()
    const input = screen.getByLabelText('テキスト条件 1 の値')
    await user.type(input, 'ニュース')
    expect(screen.getByRole('button', { name: '検索' })).not.toBeDisabled()

    await user.clear(input)

    expect(screen.queryByText('テキスト条件の値を入力してください')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '検索' })).not.toBeDisabled()
    expect(screen.getByText('指定なし（すべての番組が対象）')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '条件を追加' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'テキスト条件 1 を削除' }),
    ).not.toBeInTheDocument()
  })

  it('値が空の 1 行目で除外・対象・モードを変えても未実体化のまま検索できる', async () => {
    stubApi()
    const user = userEvent.setup()
    renderPage()

    await waitForServiceChip()
    const searchButton = screen.getByRole('button', { name: '検索' })

    await user.click(screen.getByRole('button', { name: '除外' }))
    expect(searchButton).not.toBeDisabled()
    await user.selectOptions(screen.getByLabelText('テキスト条件 1 の対象'), 'description')
    expect(searchButton).not.toBeDisabled()
    await user.selectOptions(screen.getByLabelText('テキスト条件 1 のモード'), 'regex')
    expect(searchButton).not.toBeDisabled()

    expect(screen.queryByText('テキスト条件の値を入力してください')).not.toBeInTheDocument()
    expect(screen.getByText('指定なし（すべての番組が対象）')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '条件を追加' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'テキスト条件 1 を削除' }),
    ).not.toBeInTheDocument()
  })

  it('未実体化の 1 行目で選んだ除外を、値の入力時に保持して送る', async () => {
    const { searchBodies } = stubApi()
    const user = userEvent.setup()
    renderPage()

    await waitForServiceChip()
    await user.click(screen.getByRole('button', { name: '除外' }))
    await user.type(screen.getByLabelText('テキスト条件 1 の値'), 'ニュース')
    await user.click(screen.getByRole('button', { name: '検索' }))

    await waitFor(() => expect(searchBodies).toHaveLength(1))
    expect(searchBodies[0]).toEqual({
      textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース', negate: true }],
    })
  })

  it('複数行では 1 行目の値を全消ししても行を残す', async () => {
    stubApi()
    const user = userEvent.setup()
    renderPage()

    await waitForServiceChip()
    await user.type(screen.getByLabelText('テキスト条件 1 の値'), 'ニュース')
    await user.click(screen.getByRole('button', { name: '条件を追加' }))
    await user.type(screen.getByLabelText('テキスト条件 2 の値'), 'ドラマ')

    await user.clear(screen.getByLabelText('テキスト条件 1 の値'))

    expect(screen.getAllByLabelText(/^テキスト条件 \d+ の値$/)).toHaveLength(2)
    expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('')
    expect(screen.getByLabelText('テキスト条件 2 の値')).toHaveValue('ドラマ')
    expect(
      screen.getByRole('button', { name: 'テキスト条件 1 を削除' }),
    ).toBeInTheDocument()
  })

  it('検索前の案内と 0 件の案内を混同しない', async () => {
    stubApi()
    renderPage()

    // サービスの取得を待ってから見る（待たずに見ると、まだ何も描かれていない
    // 状態を「案内が出ている」と読み違えうる）
    expect(await waitForServiceChip()).toBeInTheDocument()
    expect(screen.getByText('条件を指定して検索してください')).toBeInTheDocument()
    expect(screen.queryByText('条件に一致する番組がありません')).not.toBeInTheDocument()

    await addKeyword('該当しない語')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    expect(await screen.findByText('条件に一致する番組がありません')).toBeInTheDocument()
    // 検索したあとに「条件を指定してください」が残っていてはならない
    expect(screen.queryByText('条件を指定して検索してください')).not.toBeInTheDocument()
  })

  it('キーワードに一致した番組だけを出す', async () => {
    const { searchBodies } = stubApi()
    renderPage()

    await addKeyword('ニュース')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByText('1 件')).toBeInTheDocument()
    expect(screen.queryByText('深夜ドラマ')).not.toBeInTheDocument()
    // サービス名と放送時間も番組リストと同じ語彙で出る（サービス名は
    // 絞り込みチップにも出るので、結果一覧の中に限って探す）
    const results = within(screen.getByTestId('search-results'))
    expect(results.getByText('NHK総合')).toBeInTheDocument()
    expect(results.getByText('30分')).toBeInTheDocument()

    expect(searchBodies).toEqual([
      { textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }] },
    ])
  })

  it('値の欄は enterKeyHint=search を持ち、Enter で検索が送られる', async () => {
    const { searchBodies } = stubApi()
    renderPage()
    await addKeyword('ニュース')

    const value = screen.getByLabelText('テキスト条件 1 の値')
    expect(value).toHaveAttribute('enterkeyhint', 'search')

    await userEvent.type(value, '{Enter}')
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(searchBodies).toEqual([
      { textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }] },
    ])
  })

  it('検索結果の件数を status として通知する', async () => {
    stubApi()
    renderPage()

    await addKeyword('ニュース')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    expect(await screen.findByRole('status')).toHaveTextContent('1 件')
  })

  it('チップで選んだ条件がリクエストに乗る', async () => {
    const { searchBodies } = stubApi()
    renderPage()

    // サービスチップはサービス一覧が届いてから出る
    await waitForServiceChip()
    await userEvent.click(screen.getByRole('button', { name: 'NHKEテレ' }))
    await userEvent.click(screen.getByRole('button', { name: 'ドラマ' }))
    await userEvent.click(screen.getByRole('button', { name: '無料のみ' }))
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    // ジャンル 3（ドラマ）で絞ったので、genres = [0] の番組は 1 件も残らない
    expect(await screen.findByText('条件に一致する番組がありません')).toBeInTheDocument()
    expect(searchBodies).toEqual([
      {
        isFree: true,
        genres: [3],
        services: [{ networkId: 32737, serviceId: 1032 }],
      },
    ])
  })

  it('不正な正規表現ではサーバーのメッセージを見せる', async () => {
    stubApi()
    renderPage()

    await addKeyword('(', '正規表現')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    expect(await screen.findByText('検索に失敗しました')).toBeInTheDocument()
    // 黙って 0 件にしない。理由を出さないと「書き方が悪い」のか
    // 「該当なし」なのかが区別できない
    expect(screen.getByText(invalidRegexMessage)).toBeInTheDocument()
    expect(screen.queryByText('条件に一致する番組がありません')).not.toBeInTheDocument()
  })

  it('正しい正規表現ではエラーを出さない', async () => {
    stubApi()
    renderPage()

    await addKeyword('^ニュース', '正規表現')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    // 結果が出揃うのを待ってから不在を確認する（待たずに見ると、
    // 検索が解決する前の状態を見て通ってしまう）
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.queryByText('検索に失敗しました')).not.toBeInTheDocument()
  })

  it('曜日を 1 つも選んでいない時間帯では検索しない', async () => {
    const { searchBodies } = stubApi()
    renderPage()

    expect(await waitForServiceChip()).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '時間帯を追加' }))

    const weekdays = screen.getByRole('group', { name: '時間帯 1 の曜日' })
    for (const label of ['月', '火', '水', '木', '金', '土', '日']) {
      await userEvent.click(await screen.findByRole('button', { name: label }))
      expect(weekdays).toBeInTheDocument()
    }

    // weekdays = 0 は rulequery が範囲外エラーにする（API は 400 にしないので 500）
    expect(screen.getByRole('alert')).toHaveTextContent('時間帯には曜日を 1 つ以上選んでください')
    expect(screen.getByRole('button', { name: '検索' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: '検索' }))
    expect(searchBodies).toEqual([])

    // ボタンの無効化だけに頼らない。Enter による暗黙の送信は既定ボタンが
    // 無効でも submit が届きうるので、フォーム自身も送らないことを確かめる
    fireEvent.submit(screen.getByRole('form', { name: '検索条件' }))
    expect(searchBodies).toEqual([])

    // 曜日を戻すと、次は幅ゼロの時間帯が止める（開始 = 終了 = 00:00）
    await userEvent.click(screen.getByRole('button', { name: '毎日' }))
    expect(screen.getByRole('alert')).toHaveTextContent(
      '時間帯の開始と終了には違う時刻を指定してください',
    )

    // 幅のある時間帯にすると検索できる。`type` は time 入力に 1 文字ずつ入れる
    // ため中間状態（00:59）で確定してしまうので、値の差し替えで入力する
    fireEvent.change(screen.getByLabelText('時間帯 1 の終了'), { target: { value: '23:00' } })
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    await waitFor(() => expect(searchBodies).toHaveLength(1))
    expect(searchBodies[0]).toEqual({ times: [{ weekdays: 127, startSec: 0, endSec: 82_800 }] })
  })

  it('結果が多いときは区切って表示し、さらに表示で増える', async () => {
    stubApi()
    renderPage()

    expect(await waitForServiceChip()).toBeInTheDocument()
    // 条件なしの検索は「全番組」という正しい問い。止めない
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    expect(await screen.findByText('37 件 — 30 件を表示')).toBeInTheDocument()
    expect(await screen.findByText('番組 1')).toBeInTheDocument()
    // 開始時刻順でも、詰め物のあとに来る 2 件は最初のページに入らない
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'さらに表示' }))

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByText('37 件')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'さらに表示' })).not.toBeInTheDocument()
  })

  it('検索結果を開始時刻順に並べ、日付が変わる箇所にヘッダを出す', async () => {
    const early = program(900, 1024, '時刻が早い番組')
    early.startAt = new Date(origin - 24 * 60 * 60_000).toISOString()
    early.endAt = new Date(origin - 24 * 60 * 60_000 + early.durationMs).toISOString()
    stubApi({ extraPrograms: [early] })
    renderPage()

    await waitForServiceChip()
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    const results = await screen.findByTestId('search-results')
    const rows = within(results).getAllByRole('listitem')
    expect(within(rows[0] as HTMLElement).getByText('時刻が早い番組')).toBeInTheDocument()
    expect(within(results).getAllByTestId('search-result-date-heading')).toHaveLength(4)

    // 最初の 30 件を時刻順に切るため、高い programId の番組でも先頭ページに入る。
    expect(screen.queryByRole('button', { name: 'さらに表示' })).toBeInTheDocument()
  })

  it('検索レスポンスの表示情報だけで行を描画し、番組詳細を取得しない', async () => {
    const { programDetailRequests } = stubApi()
    renderPage()

    await addKeyword('幽霊')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    // 検索結果が持つ表示情報だけで行が描画される。
    expect(await screen.findByText('1 件')).toBeInTheDocument()
    expect(await screen.findByText('幽霊')).toBeInTheDocument()
    expect(programDetailRequests).toHaveLength(0)
  })

  it('条件をクリアすると検索前の状態に戻る', async () => {
    stubApi()
    renderPage()

    await addKeyword('ニュース')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '条件をクリア' }))

    expect(screen.getByText('条件を指定して検索してください')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()
    // テキスト条件の 1 行目は「条件を追加」を押さなくても常に見かけ上出ている
    // ため存在チェックはできない（issue #305）。クリア後に入っていた値まで
    // 引き継いでいないことを、値が空であることで確かめる。
    expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('')
  })

  describe('値札（コストの見込み）', () => {
    it('未検索と 0 件を混同しない', async () => {
      stubApi()
      renderPage()

      expect(await waitForServiceChip()).toBeInTheDocument()
      expect(
        screen.getByText(
          '検索すると、この条件で保存した場合の週あたりの見込み（件数・録画時間）が表示されます',
        ),
      ).toBeInTheDocument()

      await addKeyword('該当しない語')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))

      // 0 件でも「まだ検索していない」の文言には戻らない
      expect(
        await screen.findByText(/この条件で保存すると、週あたり見込みで約 0 件・約 0分/),
      ).toBeInTheDocument()
      expect(
        screen.queryByText(
          '検索すると、この条件で保存した場合の週あたりの見込み（件数・録画時間）が表示されます',
        ),
      ).not.toBeInTheDocument()
    })

    it('1 件マッチしたときは 7 日換算した件数・時間が出る', async () => {
      stubApi()
      renderPage()

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      // 1 件 * 7/8 = 0.875 → 約 1 件。30 分（1_800_000ms）* 7/8 = 26.25 分 → 約 26分。
      const summary = await screen.findByText(
        /この条件で保存すると、週あたり見込みで約 1 件・約 26分/,
      )
      expect(summary.textContent).not.toContain('先頭')
    })

    it('検索結果全件の durationMs を使い、表示件数に関係なく番組詳細を取得しない', async () => {
      const { programDetailRequests } = stubApi()
      renderPage()

      expect(await waitForServiceChip()).toBeInTheDocument()
      // 条件なしの検索で 37 件（pageSize=30 を超える）に当てる。
      await userEvent.click(screen.getByRole('button', { name: '検索' }))

      // 37 件 * 7/8 = 32.375 → 約 32 件。全 37 件が一様に 30 分（1_800_000ms）なので、
      // 合計は 971.25 分 = 16時間11分。
      await screen.findByText(/この条件で保存すると、週あたり見込みで約 32 件・約 16時間11分/)
      expect(screen.getByText(/この条件で保存すると/).textContent).not.toContain('先頭')
      expect(programDetailRequests).toHaveLength(0)

      await userEvent.click(screen.getByRole('button', { name: 'さらに表示' }))

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      expect(programDetailRequests).toHaveLength(0)
    })

    it('期間条件で絞っている検索では 8 日換算の根拠を出さず、実際より小さく出ることを明記する（両方向）', async () => {
      stubApi()
      renderPage()

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))

      // 期間を指定していない: 「8 日分を 7 日換算」という根拠が出る
      const withoutPeriod = await screen.findByText(
        /この条件で保存すると、週あたり見込みで約 1 件・約 26分/,
      )
      expect(withoutPeriod.textContent).toContain('8 日分を 7 日換算')
      expect(withoutPeriod.textContent).not.toContain('期間条件で絞っている')

      // 期間を指定する: 観測スパンが 8 日ではなくなるため、8 日を根拠にした文言を
      // 出さず、実際より小さく出ることを明記する
      fireEvent.change(screen.getByLabelText('開始日時'), {
        target: { value: '2020-01-01T00:00' },
      })
      await userEvent.click(screen.getByRole('button', { name: '検索' }))

      await waitFor(() => {
        const withPeriod = screen.getByText(
          /この条件で保存すると、週あたり見込みで約 1 件・約 26分/,
        )
        expect(withPeriod.textContent).not.toContain('8 日分を 7 日換算')
        expect(withPeriod.textContent).toContain(
          '期間条件で絞っているため、週あたりの見込みは実際より小さく出ます',
        )
      })
    })

    it('期間の根拠は実行した検索から導く: 下書きを触っても再検索するまで変わらない（両方向）', async () => {
      stubApi()
      renderPage()

      // 期間を入れて検索する
      await addKeyword('ニュース')
      fireEvent.change(screen.getByLabelText('開始日時'), {
        target: { value: '2020-01-01T00:00' },
      })
      await userEvent.click(screen.getByRole('button', { name: '検索' }))
      await waitFor(() => {
        expect(screen.getByText(/この条件で保存すると/).textContent).toContain(
          '期間条件で絞っている',
        )
      })

      // 再検索せずに期間欄だけを空にする。値札の数値（件数・時間）は「期間で
      // 絞った検索」の産物のままなので、その根拠の文言も変わってはならない
      // （変わると、期間で絞った数値に「8 日分を 7 日換算」という偽の根拠が付く）
      fireEvent.change(screen.getByLabelText('開始日時'), { target: { value: '' } })
      // 先に下書きが反映された（＝値札も再レンダーされた）ことを確かめる。これが
      // 無いと、再レンダー前にアサートして空虚に成功しうる
      await waitFor(() => {
        expect(screen.getByLabelText<HTMLInputElement>('開始日時').value).toBe('')
      })
      const afterClear = screen.getByText(/この条件で保存すると/)
      expect(afterClear.textContent).not.toContain('8 日分を 7 日換算')
      expect(afterClear.textContent).toContain('期間条件で絞っている')

      // 逆向き: 期間なしで検索し直すと根拠が戻る
      await userEvent.click(screen.getByRole('button', { name: '検索' }))
      await waitFor(() => {
        expect(screen.getByText(/この条件で保存すると/).textContent).toContain('8 日分を 7 日換算')
      })

      // 再検索せずにフォームへ期間を打ち込んでも、8 日基準の正しい見積もりに
      // 「実際より小さく出ます」という誤った但し書きは付かない
      fireEvent.change(screen.getByLabelText('開始日時'), {
        target: { value: '2020-01-02T00:00' },
      })
      await waitFor(() => {
        expect(screen.getByLabelText<HTMLInputElement>('開始日時').value).toBe('2020-01-02T00:00')
      })
      const afterType = screen.getByText(/この条件で保存すると/)
      expect(afterType.textContent).toContain('8 日分を 7 日換算')
      expect(afterType.textContent).not.toContain('期間条件で絞っている')
    })
  })

  describe('保存時に追加される容量不足（issue #1114）', () => {
    function previewOverage(site = 'default'): CapacityOverage {
      const startMs = origin + 100 * 3_600_000
      return {
        site,
        startAt: new Date(startMs + 5 * 60_000).toISOString(),
        endAt: new Date(startMs + 25 * 60_000).toISOString(),
        shortfall: 1,
        jammedTypes: ['GR'],
      }
    }

    it('保存時に追加される不足区間と時刻を表示し、実行した条件付き番組表へ案内する', async () => {
      const overage = previewOverage()
      const { capacityPreviewRequests, searchBodies } = stubApi({
        capacityPreviewOverages: [overage],
      })
      renderPage()

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()

      const note = await screen.findByRole('list', { name: '保存時に追加される容量不足' })
      const item = within(note).getByRole('listitem')
      // TZ は vite.config.ts で Asia/Tokyo に固定。同日の終了は時刻だけ。
      expect(item.querySelector('p')?.textContent).toBe(
        '8/3 01:05〜01:25 はチューナーが不足しています（GR が 1 本不足）',
      )
      expect(capacityPreviewRequests).toHaveLength(1)
      expect(capacityPreviewRequests[0]).toEqual(searchBodies[0])

      const link = within(item).getByRole('link', {
        name: 'この時間帯の一致番組を番組表で見る',
      })
      const url = new URL(link.getAttribute('href') ?? '', window.location.origin)
      expect(url.pathname).toBe('/programs')
      expect(url.searchParams.get('view')).toBe('grid')
      expect(Number(url.searchParams.get('at'))).toBe(Date.parse(overage.startAt))
      expect(JSON.parse(url.searchParams.get('cond') ?? 'null')).toEqual(searchBodies[0])

      // 下書きだけを編集しても、結果・警告・リンクの条件は実行した検索のまま保つ。
      const input = screen.getByLabelText('テキスト条件 1 の値')
      await userEvent.clear(input)
      await userEvent.type(input, '深夜')
      expect(capacityPreviewRequests).toHaveLength(1)
      expect(url.searchParams.get('cond')).toContain('ニュース')
    })

    it('複数サイト構成では不足区間の site を示す', async () => {
      stubApi({
        sites: ['default', 'takamatsu'],
        capacityPreviewOverages: [previewOverage('takamatsu')],
      })
      renderPage()

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))

      const note = await screen.findByRole('list', { name: '保存時に追加される容量不足' })
      expect(within(note).getByRole('listitem')).toHaveTextContent('takamatsuのチューナー')
    })

    it('既存ルール編集時は同じ検索条件に ruleId を添えてプレビューする', async () => {
      const { capacityPreviewRequests, searchBodies } = stubApi({ rules: [ruleFixture] })
      renderPage(['/search?ruleId=7'])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await waitFor(() => expect(capacityPreviewRequests).toHaveLength(1))
      expect(capacityPreviewRequests[0]).toEqual({ ...searchBodies[0], ruleId: 7 })
    })

    it('不足区間が無い成功応答は沈黙し、収まるとは言わない', async () => {
      const { capacityPreviewRequests } = stubApi()
      renderPage()

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await waitFor(() => expect(capacityPreviewRequests).toHaveLength(1))

      expect(screen.queryByRole('list', { name: '保存時に追加される容量不足' })).not.toBeInTheDocument()
      expect(screen.queryByText(/収まります|不足しません/)).not.toBeInTheDocument()
    })

    it('容量プレビュー中は何も描かず（CLS を起こさず）、肯定的な保証も出さない', async () => {
      const { capacityPreviewRequests, unresolvedCapacityPreviews } = stubApi({
        holdCapacityPreview: true,
      })
      renderPage()

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await waitFor(() => expect(capacityPreviewRequests).toHaveLength(1))

      // 要求が未解決のまま（= 本当に取得中）であることを先に確かめてから沈黙を assert する。
      await waitFor(() => expect(unresolvedCapacityPreviews()).toBe(1))
      expect(screen.queryByText(/確認中/)).not.toBeInTheDocument()
      expect(screen.queryByRole('list', { name: '保存時に追加される容量不足' })).not.toBeInTheDocument()
      expect(screen.queryByText(/収まります|不足しません/)).not.toBeInTheDocument()
    })

    it('容量プレビュー失敗を明示し、肯定的な保証を出さない', async () => {
      const { capacityPreviewRequests } = stubApi({ capacityPreviewError: true })
      renderPage()

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: '検索' }))
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await waitFor(() => expect(capacityPreviewRequests).toHaveLength(1))

      expect(await screen.findByText('追加される容量不足を確認できませんでした')).toBeInTheDocument()
      expect(screen.queryByText(/収まります|不足しません/)).not.toBeInTheDocument()
    })
  })

})

describe('検索結果から単発予約（issue #684）', () => {
  it('予約一覧の取得に失敗すると状態を知らせ、再試行まで未予約行を操作できない', async () => {
    const { fetchMock } = stubApi({ reservationsFailures: 1 })
    renderPage()

    expect(await screen.findByText('予約状態の取得に失敗しました')).toBeInTheDocument()

    await addKeyword('ニュース')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))
    const results = within(await screen.findByTestId('search-results'))
    const row = results.getByText('ニュース7').closest('li')
    expect(row).not.toBeNull()
    const rowElement = row as HTMLElement
    await expandProgramRow(rowElement)
    const reserveButton = within(rowElement).getByRole('button', { name: '予約' })
    expect(reserveButton).toBeDisabled()

    await userEvent.click(reserveButton)
    expect(
      fetchMock.mock.calls.filter((call) => {
        const url = new URL(String(call[0]), 'http://localhost')
        return (
          url.pathname === `/api/sites/default/programs/${news.programId}/intent` &&
          (call[1] as RequestInit | undefined)?.method === 'PUT'
        )
      }),
    ).toHaveLength(0)

    await userEvent.click(screen.getByRole('button', { name: '再試行' }))
    await waitFor(() =>
      expect(screen.queryByText('予約状態の取得に失敗しました')).not.toBeInTheDocument(),
    )
    await userEvent.click(within(rowElement).getByRole('button', { name: '予約' }))
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some((call) => {
          const url = new URL(String(call[0]), 'http://localhost')
          return (
            url.pathname === `/api/sites/default/programs/${news.programId}/intent` &&
            (call[1] as RequestInit | undefined)?.method === 'PUT'
          )
        }),
      ).toBe(true)
    })
  })

  it('結果行の予約ボタンから番組を探し直さずに予約できる', async () => {
    const { fetchMock } = stubApi()
    renderPage()

    await addKeyword('ニュース')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    const results = within(await screen.findByTestId('search-results'))
    const row = results.getByText('ニュース7').closest('li')
    expect(row).not.toBeNull()
    const rowElement = row as HTMLElement
    await expandProgramRow(rowElement)
    await userEvent.click(within(rowElement).getByRole('button', { name: '予約' }))

    await waitFor(() => {
      const intentCall = fetchMock.mock.calls.find((call) => {
        const url = new URL(String(call[0]), 'http://localhost')
        return (
          url.pathname === `/api/sites/default/programs/${news.programId}/intent` &&
          (call[1] as RequestInit | undefined)?.method === 'PUT'
        )
      })
      expect(intentCall).toBeDefined()
      if (intentCall === undefined) throw new Error('予約 intent が送信されていません')
      expect(JSON.parse(String((intentCall[1] as RequestInit).body))).toEqual({ action: 'record' })
    })

    expect(within(rowElement).getByRole('button', { name: '取消' })).toBeInTheDocument()
  })

  it('既存の予約を結果行から取消し、トーストの Undo で元に戻せる', async () => {
    const { fetchMock } = stubApi({ reservations: [reservation(news.programId)] })
    renderPage()

    await addKeyword('ニュース')
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    const results = within(await screen.findByTestId('search-results'))
    const row = results.getByText('ニュース7').closest('li')
    expect(row).not.toBeNull()
    const rowElement = row as HTMLElement
    await expandProgramRow(rowElement)

    await userEvent.click(within(rowElement).getByRole('button', { name: '取消' }))
    expect(await screen.findByText('予約を取消しました')).toBeInTheDocument()
    expect(within(rowElement).getByRole('button', { name: '予約' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '元に戻す' }))
    expect(within(rowElement).getByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(await screen.findByText('予約を元に戻しました')).toBeInTheDocument()

    await waitFor(() => {
      const intentBodies = fetchMock.mock.calls
        .filter((call) => {
          const url = new URL(String(call[0]), 'http://localhost')
          return (
            url.pathname === `/api/sites/default/programs/${news.programId}/intent` &&
            (call[1] as RequestInit | undefined)?.method === 'PUT'
          )
        })
        .map((call) => JSON.parse(String((call[1] as RequestInit).body)))
      expect(intentBodies).toEqual([{ action: 'skip' }, { action: 'record' }])
    })
  })
})

/**
 * issue #531 受け入れ:
 * - 「検索結果が `[{site, programId}]` を描画し、同一放送が 2 サイトでマッチ
 *   したときに key が重複しない」
 * - 「検索結果の表示情報を使い、site ごとの番組詳細 GET を発行しない」
 * - 「値札の件数が予約数（= 行数）と一致することを主張するテストがある」
 * - 「結果行だけ先頭サイト解決という非対称を無自覚に残さない」（serviceById）
 *
 * `stubApi` は `default` 1 サイト固定の巨大なフィクスチャなので、ここは
 * 影響を局所化するため独立した最小限のスタブを使う。
 */
describe('複数サイトの検索結果（issue #531）', () => {
  // **siteA は `test/router.tsx` の `testSite`（'default'）に合わせる。**
  // `renderInRouter`（`renderPage` が使う）は単一 site fixture を使うので、
  // `GET /api/sites` の応答に関わらずこの値になる（予約 intent のパスが
  // これで決まる）。
  const siteA = 'default'
  const siteB = 'takamatsu'
  // A・B はどちらも「瀬戸内海放送」ではなく別名にして、行の service 名が
  // 自サイトの登録から来ていることを見分けられるようにする。
  const serviceA: Service = {
    id: 100_001,
    networkId: 1,
    serviceId: 1,
    name: '局A',
    channelType: 'GR',
    channel: '1',
    remoteControlKeyId: 1,
    hasLogoData: false,
    hasPrograms: true,
  }
  const serviceB: Service = {
    id: 200_002,
    networkId: 2,
    serviceId: 2,
    name: '局B',
    channelType: 'GR',
    channel: '2',
    remoteControlKeyId: 2,
    hasLogoData: false,
    hasPrograms: true,
  }

  function programAt(site: string, service: Service, name: string): Program {
    return {
      programId: 500,
      networkId: service.networkId,
      serviceId: service.serviceId,
      eventId: 500,
      startAt: new Date(origin).toISOString(),
      endAt: new Date(origin + 1_800_000).toISOString(),
      durationMs: 1_800_000,
      name: `${name}（${site}）`,
      description: `説明（${site}）`,
      genres: [0],
      isFree: true,
    }
  }
  const programA = programAt(siteA, serviceA, 'ニュース')
  const programB = programAt(siteB, serviceB, 'ニュース')

  /**
   * stubMultiSiteApi は「同一放送（programId 500）が default と takamatsu の
   * 両方でマッチした」状況だけを再現する最小のスタブ。`renderPage`
   * （`renderInRouter`）は routing site を `testSite`（'default'）に
   * 固定するが、検索リクエスト自体は `/api/programs/search`
   * に届く --- 実際に複数 site の行を返せるのは、この 1 本の検索が
   * `sites`（空 = 全サイト）で default と takamatsu の両方の EPG を横断して
   * 引くため（Go 側の仕事。ここはその応答の形だけを固定する）。
   */
  function stubMultiSiteApi(initialReservations: Reservation[] = []) {
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/sites') return Promise.resolve(jsonResponse([siteA, siteB]))
      if (url.pathname === `/api/sites/${siteA}/services`) {
        return Promise.resolve(jsonResponse([serviceA]))
      }
      if (url.pathname === `/api/sites/${siteB}/services`) {
        return Promise.resolve(jsonResponse([serviceB]))
      }
      if (url.pathname === '/api/encode-profiles') return Promise.resolve(jsonResponse([]))
      if (url.pathname === '/api/capacity/preview' && method === 'POST') {
        return Promise.resolve(jsonResponse([]))
      }
      if (url.pathname === '/api/reservations/schedule') {
        return Promise.resolve(jsonResponse(initialReservations))
      }
      const intent = /^\/api\/sites\/([^/]+)\/programs\/(\d+)\/intent$/.exec(url.pathname)
      if (intent && (method === 'PUT' || method === 'DELETE')) {
        return Promise.resolve(new Response(null, { status: 204 }))
      }
      if (url.pathname === `/api/sites/${siteA}/programs/500`) {
        return Promise.resolve(jsonResponse(programA))
      }
      if (url.pathname === `/api/sites/${siteB}/programs/500`) {
        return Promise.resolve(jsonResponse(programB))
      }
      if (url.pathname === '/api/programs/search') {
        return Promise.resolve(
          jsonResponse([
            {
              site: siteB,
              programId: programB.programId,
              networkId: programB.networkId,
              serviceId: programB.serviceId,
              startAt: programB.startAt,
              durationMs: programB.durationMs,
              name: programB.name,
              isFree: programB.isFree,
            },
            {
              site: siteA,
              programId: programA.programId,
              networkId: programA.networkId,
              serviceId: programA.serviceId,
              startAt: programA.startAt,
              durationMs: programA.durationMs,
              name: programA.name,
              isFree: programA.isFree,
            },
          ]),
        )
      }
      throw new Error(`unexpected fetch: ${url.pathname}`)
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    return fetchMock
  }

  it('2 行とも描画され、行ごとのサービス名を解決し、番組詳細を取得しない', async () => {
    const fetchMock = stubMultiSiteApi()
    // React が重複 key を検出すると console.error に警告を出す。`programId`
    // だけを key にする実装（直す前）に戻すとここで捕まる。
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderPage()

    // ルーターの初回マッチ解決とサービス一覧の取得を待ってから押す
    // （default だけが持つ「局A」チップが出れば両方済んでいる）。
    await openSearchDetails()
    await screen.findByRole('button', { name: '局A' })
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    // 2 行とも検索レスポンスが運ぶ「自分の site の名前」で描画される。
    expect(await screen.findByText('ニュース（default）')).toBeInTheDocument()
    expect(await screen.findByText('ニュース（takamatsu）')).toBeInTheDocument()

    // 件数（値札の母数）は畳まず 2 行のまま。
    expect(screen.getByText('2 件')).toBeInTheDocument()

    // 行ごとのサービス名は自サイトの登録から解決される（union）。
    // `within` で結果一覧に絞る --- 「局A」はチャンネル条件のチップにも
    // 同じ文字列で出るため、絞らないと `getByText` が複数ヒットで落ちる。
    const results = within(screen.getByTestId('search-results'))
    expect(results.getByText('局A')).toBeInTheDocument()
    expect(results.getByText('局B')).toBeInTheDocument()

    const programDetailCalls = fetchMock.mock.calls.filter((call) =>
      /^\/api\/sites\/[^/]+\/programs\/\d+$/.test(
        new URL(String(call[0]), 'http://localhost').pathname,
      ),
    )
    expect(programDetailCalls).toHaveLength(0)

    const duplicateKeyWarning = consoleError.mock.calls.some((args) =>
      args.some((a) => typeof a === 'string' && /same key/i.test(a)),
    )
    expect(duplicateKeyWarning).toBe(false)
    consoleError.mockRestore()
  })

  it('同じ programId の行を展開すると site ごとに固有の詳細領域と説明を持つ', async () => {
    stubMultiSiteApi()
    renderPage()

    await openSearchDetails()
    await screen.findByRole('button', { name: '局A' })
    await userEvent.click(screen.getByRole('button', { name: '検索' }))
    await screen.findByText('ニュース（default）')

    const rows = within(screen.getByTestId('search-results')).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    await expandProgramRow(rows[0] as HTMLElement)
    await expandProgramRow(rows[1] as HTMLElement)

    expect(rows[0]?.querySelector('button[aria-expanded]')).toHaveAttribute(
      'aria-controls',
      `program-row-detail-${siteA}-500`,
    )
    expect(rows[1]?.querySelector('button[aria-expanded]')).toHaveAttribute(
      'aria-controls',
      `program-row-detail-${siteB}-500`,
    )
    expect(document.querySelectorAll('[id^="program-row-detail-"]')).toHaveLength(2)
    expect(await screen.findByText(`説明（${siteA}）`)).toBeInTheDocument()
    expect(await screen.findByText(`説明（${siteB}）`)).toBeInTheDocument()
  })

  it('値札の件数は行数（= 予約数）で、programId で畳まない', async () => {
    stubMultiSiteApi()
    renderPage()

    await openSearchDetails()
    await screen.findByRole('button', { name: '局A' })
    await userEvent.click(screen.getByRole('button', { name: '検索' }))
    await screen.findByText('ニュース（default）')

    // totalCount=2 → countPerWeek = 2 * 7/8 = 1.75 → 「約 2 件」。
    // programId で畳んで totalCount=1 になる実装では「約 1 件」になり、
    // このテストは落ちる（実際に確認済み。下の mutation 相当のロジックは
    // `lib/capacity.ts`/`lib/rule-cost.ts` の対応するユニットテストが担う）。
    expect(await screen.findByText(/約 2 件/)).toBeInTheDocument()
  })

  it('同じ programId でも、選んだ site の行だけを予約し、予約状態も site ごとに分かれる', async () => {
    const fetchMock = stubMultiSiteApi([reservation(500, siteB)])
    renderPage()

    await openSearchDetails()
    await screen.findByRole('button', { name: '局A' })
    await userEvent.click(screen.getByRole('button', { name: '検索' }))
    await screen.findByText('ニュース（default）')

    const rows = within(screen.getByTestId('search-results')).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(requireValue(rows[0])).getByText(siteA)).toBeInTheDocument()
    expect(within(requireValue(rows[1])).getByText(siteB)).toBeInTheDocument()
    await expandProgramRow(requireValue(rows[0]))
    await expandProgramRow(requireValue(rows[1]))
    expect(within(requireValue(rows[0])).getByRole('button', { name: '予約' })).toBeInTheDocument()
    expect(within(requireValue(rows[1])).getByRole('button', { name: '取消' })).toBeInTheDocument()

    await userEvent.click(within(requireValue(rows[0])).getByRole('button', { name: '予約' }))

    await waitFor(() => {
      const intentCalls = fetchMock.mock.calls.filter((call) => {
        const url = new URL(String(call[0]), 'http://localhost')
        return url.pathname.endsWith('/intent') && (call[1] as RequestInit | undefined)?.method === 'PUT'
      })
      expect(intentCalls).toHaveLength(1)
      expect(new URL(String(intentCalls[0]?.[0]), 'http://localhost').pathname).toBe(
        `/api/sites/${siteA}/programs/500/intent`,
      )
    })
    expect(within(requireValue(rows[0])).getByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(within(requireValue(rows[1])).getByRole('button', { name: '取消' })).toBeInTheDocument()
  })
})

/**
 * 検索条件の置き場所は **URL > localStorage > 空**（docs/frontend/design.md §個人化）。
 *
 * URL は共有・ブックマークの宛先、localStorage は端末ごとの「前回の条件」。
 * どちらも下書きへ写す経路が同じ（`conditionsToDraft`）なので、取り違えると
 * 「共有リンクを開いたのに自分の前回の条件が出る」形で静かに壊れる。
 */
describe('SearchPage の条件の復元', () => {
  const lastKey = 'rokuban:search:last'
  const newsCondition = {
    textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }],
  }
  const condEntry = (cond: unknown) => [`/search?cond=${encodeURIComponent(JSON.stringify(cond))}`]

  it('?cond= で開くと条件が下書きに入り、そのまま検索される', async () => {
    const { searchBodies } = stubApi()
    renderPage(condEntry(newsCondition))

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('ニュース')
    // 開いた URL の条件がそのまま 1 回だけ送られる（同じ条件で二重に叩かない）
    expect(searchBodies).toEqual([newsCondition])
  })

  it('検索を押すと条件が URL と localStorage の両方に載る', async () => {
    const { searchBodies } = stubApi()
    const { router } = renderPage()

    await addKeyword('ニュース')
    await userEvent.click(await screen.findByRole('button', { name: '検索' }))
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()

    await waitFor(() => {
      expect((router.state.location.search as { cond?: unknown }).cond).toEqual(newsCondition)
    })
    expect(JSON.parse(localStorage.getItem(lastKey)!)).toEqual(newsCondition)
    // **押した回数だけ叩く。** `submit` が `appliedCondRef` に印を付け忘れると、
    // 自分で書き換えた URL をハイドレーション effect が拾って同じ条件を 2 回
    // 叩く（その変異でこの行が落ちることを確認済み）。
    //
    // **このハーネスで測れない部分がある。** `renderInRouter`（`test/router.tsx`）は
    // `validateSearch` を持たない最小ルートなので、`?cond=` が openapi のスキーマを
    // 通らない。「スキーマを通ると形が変わるせいで、生の JSON 比較では同じ条件を
    // 2 回叩く」という壊れ方は、ここではなく `routes.test.tsx`（validateSearch の
    // 出力の形）と `e2e/personalization.mjs` ③（実ブラウザで押下 1 回 = 1 回）が
    // 見ている。形が変わること自体は `lib/program-search.test.ts` が固定している。
    expect(searchBodies).toEqual([newsCondition])
  })

  it('URL に条件が無ければ前回の条件を下書きに戻すが、検索はしない', async () => {
    localStorage.setItem(lastKey, JSON.stringify(newsCondition))
    const { searchBodies } = stubApi()
    renderPage()

    expect(await screen.findByLabelText('テキスト条件 1 の値')).toHaveValue('ニュース')
    // 「まだ検索していない」を非同期の空虚な成功にしないため、実際に飛ぶ
    // 問い合わせ（サービス一覧）が解決するまで待ってから 0 件を主張する。
    expect(await waitForServiceChip()).toBeInTheDocument()
    expect(searchBodies).toEqual([])
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()
  })

  it('URL の条件は localStorage の前回の条件より優先される', async () => {
    localStorage.setItem(
      lastKey,
      JSON.stringify({ textMatches: [{ target: 'name', mode: 'keyword', value: '深夜' }] }),
    )
    stubApi()
    renderPage(condEntry(newsCondition))

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('ニュース')
  })

  it('壊れた前回の条件は無視して空の下書きで開く', async () => {
    localStorage.setItem(lastKey, '{textMatches:')
    stubApi()
    renderPage()

    expect(await screen.findByLabelText('テキスト条件 1 の値')).toHaveValue('')
  })

  /**
   * `submit` は `registryPending || registryError` で検索を止めるが、`?cond=`
   * のハイドレーション effect は同じゲートを持たない（`pages/search.tsx` の
   * 該当 effect のコメント参照: registry の失敗はほぼ api ロール自身の不調で、
   * ここで止めても救えるものが無く、止めると共有リンクの条件がフォームから
   * 無言で消える）。registry が壊れていても URL の条件はフォームに載ることを
   * 固定する。
   */
  it('registry が失敗（空配列）でも ?cond= の条件はフォームに載る（レビュー指摘）', async () => {
    stubApi({ sites: [] })
    renderPage(condEntry(newsCondition))

    expect(await screen.findByText('サイト一覧の取得に失敗しました')).toBeInTheDocument()
    expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('ニュース')
  })

  /**
   * `?ruleId=` はルール編集として開く経路で、条件の正本はルールにある。ここで
   * `cond` も書くと、次に開いたときどちらを写したのかが読めなくなる。
   */
  it('?ruleId= で開いた画面の検索は URL に cond を載せない', async () => {
    stubApi({ rules: [ruleFixture] })
    const { router } = renderPage(['/search?ruleId=7'])

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '検索' }))

    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(lastKey)!)).toEqual({
        textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }],
        // ruleFixture の sites（issue #531 で下書きの次元になった）がそのまま
        // ハイドレートされて送られる。
        sites: ['default'],
      })
    })
    expect((router.state.location.search as { cond?: unknown }).cond).toBeUndefined()
  })
})
