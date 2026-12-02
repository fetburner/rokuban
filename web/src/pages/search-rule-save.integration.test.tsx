/**
 * 検索画面からのルール保存（「この条件でルールを作成」・`?ruleId=N` での読み込み・
 * 上書き保存・別の新しいルールとして保存）の画面配線を検査する。
 *
 * 検査するのは、フォームの下書きが `POST /api/rules` と `PATCH /api/rules/{id}` の本文に
 * 載ること（本文は stub に届いたものを見る）、名前・確認チェック・原本保持の警告によって
 * 保存できるかどうか、`?ruleId=` の読み込みと 404 の表示、上書き保存後に画面へ留まること。
 *
 * 検査しないのは純粋な判断である。`buildRuleInput` の preserve、`hasNoConditions`、
 * `ruleNameError`、条件と下書きの相互変換は `lib/program-search.test.ts` で局所に検査する。
 * この suite はそれらの結果が画面の入力から API の本文まで届く経路だけを見る。
 *
 * ルール保存の変更理由（ルール API の本文と名前の規則）は、検索結果・値札・容量不足の
 * 変更理由と別なので、`pages/search.test.tsx` から分けた。条件入力・値札・容量不足・
 * 単発予約・複数サイトの検索結果・URL の cond 復元は、引き続き `pages/search.test.tsx` に置く。
 * fixture（stub API・番組データ・描画ヘルパー）は `test/search-page.tsx` を両方から使う。
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { Rule } from '@/api/generated'
import { requireValue } from '@/test/require-value'
import {
  addKeyword,
  openSearchDetails,
  renderPage,
  ruleFixture,
  stubApi,
  waitForServiceChip,
} from '@/test/search-page'

describe('SearchPage', () => {
  describe('この条件でルールを作成', () => {
    it('?cond= の正のキーワードとサービス 1 件から、名前に触れずルールを作成できる', async () => {
      const { createRuleBodies } = stubApi()
      const condition = {
        textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }],
        services: [{ networkId: 32736, serviceId: 1024 }],
      }
      renderPage([`/search?cond=${encodeURIComponent(JSON.stringify(condition))}`])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'この条件でルールを作成' }))
      expect(await screen.findByLabelText('名前')).toHaveValue('ニュース')

      await userEvent.click(screen.getByRole('button', { name: 'ルールを作成' }))
      await waitFor(() => expect(createRuleBodies).toHaveLength(1))
      expect(createRuleBodies[0]?.name).toBe('ニュース')
      expect(createRuleBodies[0]?.services).toEqual([{ networkId: 32736, serviceId: 1024 }])
    })

    it('名前を一度編集すると、空にしても条件変更後も候補で上書きしない', async () => {
      const { createRuleBodies } = stubApi()
      const condition = {
        textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }],
      }
      renderPage([`/search?cond=${encodeURIComponent(JSON.stringify(condition))}`])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'この条件でルールを作成' }))

      const nameInput = await screen.findByLabelText('名前')
      expect(nameInput).toHaveValue('ニュース')
      await userEvent.clear(nameInput)

      const keywordInput = screen.getByLabelText('テキスト条件 1 の値')
      await userEvent.clear(keywordInput)
      await userEvent.type(keywordInput, '深夜')
      expect(nameInput).toHaveValue('')
      expect(screen.getByRole('button', { name: 'ルールを作成' })).toBeDisabled()

      await userEvent.type(nameInput, '個別の名前')
      await userEvent.clear(keywordInput)
      await userEvent.type(keywordInput, 'ドラマ')
      expect(nameInput).toHaveValue('個別の名前')

      await userEvent.click(screen.getByRole('button', { name: 'ルールを作成' }))
      await waitFor(() => expect(createRuleBodies).toHaveLength(1))
      expect(createRuleBodies[0]?.name).toBe('個別の名前')
    })

    it('テキスト・ジャンル・時間帯の条件を落とさずに RuleInput にする（核心）', async () => {
      const { createRuleBodies } = stubApi()
      renderPage()

      expect(await waitForServiceChip()).toBeInTheDocument()

      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: 'ドラマ' }))

      await userEvent.click(screen.getByRole('button', { name: '時間帯を追加' }))
      fireEvent.change(screen.getByLabelText('時間帯 1 の終了'), { target: { value: '23:00' } })
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())

      await userEvent.click(screen.getByRole('button', { name: 'この条件でルールを作成' }))
      await userEvent.clear(screen.getByLabelText('名前'))
      await userEvent.type(screen.getByLabelText('名前'), 'テストルール')
      await userEvent.click(screen.getByRole('button', { name: 'ルールを作成' }))

      await waitFor(() => expect(createRuleBodies).toHaveLength(1))
      expect(createRuleBodies[0]).toEqual({
        name: 'テストルール',
        enabled: true,
        priority: 10,
        keepOriginal: 'always',
        encodeProfiles: [],
        textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }],
        genres: [3],
        times: [{ weekdays: 127, startSec: 0, endSec: 82_800 }],
      })
      expect(await screen.findByText('ルールを作成しました')).toBeInTheDocument()
    })

    /**
     * 期間指定の副作用の注意書きは警告なので琥珀（`--warning`）。jsdom は色を
     * 計算しないのでクラス名を見る（docs/frontend/design.md「色は信号のみ」）。
     */
    it('期間指定の注意書きは警告の信号色（琥珀）で出る', async () => {
      stubApi()
      renderPage()

      expect(await waitForServiceChip()).toBeInTheDocument()
      await addKeyword('ニュース')
      fireEvent.change(screen.getByLabelText('開始日時'), {
        target: { value: '2026-08-12T21:00' },
      })
      await userEvent.click(screen.getByRole('button', { name: 'この条件でルールを作成' }))

      const note = screen.getByText(/期間を指定したまま作成すると/)
      expect(note).toHaveClass('text-warning')
      expect(note.className).not.toMatch(/amber|yellow|orange/)
    })

    it('名前が空だと保存できない', async () => {
      stubApi()
      renderPage()

      expect(await waitForServiceChip()).toBeInTheDocument()
      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: 'この条件でルールを作成' }))
      await userEvent.clear(screen.getByLabelText('名前'))

      expect(screen.getByRole('button', { name: 'ルールを作成' })).toBeDisabled()
      expect(screen.getByText('名前は必須です')).toBeInTheDocument()

      await userEvent.type(screen.getByLabelText('名前'), 'テスト')
      expect(screen.getByRole('button', { name: 'ルールを作成' })).not.toBeDisabled()
    })

    it('エンコード後に原本を削除する警告を一度だけ表示し、保存は止める', async () => {
      const { createRuleBodies } = stubApi()
      renderPage()

      expect(await waitForServiceChip()).toBeInTheDocument()
      await addKeyword('ニュース')
      await userEvent.click(screen.getByRole('button', { name: 'この条件でルールを作成' }))
      await userEvent.selectOptions(screen.getByLabelText('原本の保持'), 'until_encoded')

      expect(
        screen.getAllByText(
          'エンコード後に原本を削除するには、プロファイルを 1 つ以上選んでください',
          { exact: true },
        ),
      ).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'ルールを作成' })).toBeDisabled()
      expect(createRuleBodies).toHaveLength(0)
    })

    it('条件を1つも指定していない状態での保存は確認チェックを挟む', async () => {
      const { createRuleBodies } = stubApi()
      renderPage()

      expect(await waitForServiceChip()).toBeInTheDocument()
      // 条件を何も足さずに開く（emptyDraft は draftError を持たないのでボタンは押せる）
      await userEvent.click(screen.getByRole('button', { name: 'この条件でルールを作成' }))
      await userEvent.type(screen.getByLabelText('名前'), 'なんでも')

      expect(screen.getByText(/条件を 1 つも指定していません/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'ルールを作成' })).toBeDisabled()

      await userEvent.click(
        screen.getByRole('checkbox', { name: /すべての番組が対象になることを理解した上で作成します/ }),
      )
      expect(screen.getByRole('button', { name: 'ルールを作成' })).not.toBeDisabled()

      await userEvent.click(screen.getByRole('button', { name: 'ルールを作成' }))
      await waitFor(() => expect(createRuleBodies).toHaveLength(1))
      expect(createRuleBodies[0]).toEqual({
        name: 'なんでも',
        enabled: true,
        priority: 10,
        keepOriginal: 'always',
        encodeProfiles: [],
      })
    })

    /**
     * issue #531 レビュー指摘: `sites` はスコープ軸であって条件ではないので、
     * サイトのチップだけを選んだ下書きも「全番組が対象になる」確認を
     * スキップしてはならない（`hasNoConditions` が `buildSearchRequest` の
     * キーをそのまま数えていた実装では、`sites` キーが 1 つ増えるだけで
     * 確認が無音でスキップされていた）。
     */
    it('サイトのチップだけを選んだ状態での保存も確認チェックを挟む', async () => {
      const { createRuleBodies } = stubApi({ sites: ['default', 'site2'] })
      renderPage()

      expect(await waitForServiceChip()).toBeInTheDocument()
      const group = screen.getByRole('group', { name: 'サイト' })
      await userEvent.click(within(group).getByRole('button', { name: 'site2' }))

      await userEvent.click(screen.getByRole('button', { name: 'この条件でルールを作成' }))
      await userEvent.type(screen.getByLabelText('名前'), 'サイト限定')

      // sites しか選んでいないので、依然「条件なし」の確認が要る。
      expect(screen.getByText(/条件を 1 つも指定していません/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'ルールを作成' })).toBeDisabled()

      await userEvent.click(
        screen.getByRole('checkbox', { name: /すべての番組が対象になることを理解した上で作成します/ }),
      )
      await userEvent.click(screen.getByRole('button', { name: 'ルールを作成' }))

      await waitFor(() => expect(createRuleBodies).toHaveLength(1))
      expect(createRuleBodies[0]?.sites).toEqual(['site2'])
    })
  })

  describe('?ruleId=N で既存ルールの条件を開く', () => {
    it('条件が復元され、検索が自動実行される', async () => {
      stubApi({ rules: [ruleFixture] })
      renderPage(['/search?ruleId=7'])

      expect(await screen.findByText(/ニュースルール」の条件を編集中/)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'ルール一覧に戻る' })).toBeInTheDocument()

      // ユーザーが検索ボタンを押さなくても自動実行される
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('ニュース')
    })

    it('存在しない ruleId では無言の空白にせず 404 と分かる表示をする', async () => {
      stubApi({ rules: [] })
      renderPage(['/search?ruleId=999'])

      expect(await screen.findByText(/ルール #999 が見つかりません/)).toBeInTheDocument()
      // 見つからない以上、条件フォームは空のまま（存在しないルールの条件を
      // 捏造しない）。1 行目は「条件を追加」を押さなくても常に見かけ上出て
      // いるため（issue #305）、存在ではなく値が空であることで確かめる。
      expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('')
    })

    it('条件を変更して上書き保存すると PATCH に変更後の条件が乗り、画面に留まる（核心）', async () => {
      const { updateRuleBodies, createRuleBodies } = stubApi({ rules: [ruleFixture] })
      const { router } = renderPage(['/search?ruleId=7'])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      expect(
        screen.getByRole('form', { name: 'ルールの条件を編集' }),
      ).toBeInTheDocument()

      // ハイドレートされた条件（'ニュース'）を書き換える。上書き保存は
      // このフォームの下書き（画面に見えている値）をそのまま送るべきで、
      // 元のルールの条件をそのまま再送ってはならない。
      const input = screen.getByLabelText('テキスト条件 1 の値')
      await userEvent.clear(input)
      await userEvent.type(input, '深夜')
      expect(screen.getByLabelText('名前')).toHaveValue('ニュースルール')

      await userEvent.click(screen.getByRole('button', { name: 'ルールを上書き保存' }))

      await waitFor(() => expect(updateRuleBodies).toHaveLength(1))
      expect(updateRuleBodies[0]?.id).toBe(7)
      expect(updateRuleBodies[0]?.data).toMatchObject({
        name: 'ニュースルール',
        textMatches: [{ target: 'name', mode: 'keyword', value: '深夜' }],
      })
      expect(
        await screen.findByText('ルール「ニュースルール」を上書き保存しました'),
      ).toBeInTheDocument()

      // 別の新しいルールとして保存する副動作は呼んでいない
      expect(createRuleBodies).toHaveLength(0)

      // /rules へは遷移せず、この画面（フォームごと）に留まる。条件を詰め直す
      // 作業の途中で画面が飛ぶと作業が切れるため。
      expect(router.state.location.pathname).toBe('/search')
      expect(
        screen.getByRole('form', { name: 'ルールの条件を編集' }),
      ).toBeInTheDocument()
    })

    it('エンコード後に原本を削除する警告を一度だけ表示し、上書き保存は止める', async () => {
      const { updateRuleBodies } = stubApi({ rules: [ruleFixture] })
      renderPage(['/search?ruleId=7'])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await userEvent.selectOptions(screen.getByLabelText('原本の保持'), 'until_encoded')

      expect(
        screen.getAllByText(
          'エンコード後に原本を削除するには、プロファイルを 1 つ以上選んでください',
          { exact: true },
        ),
      ).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'ルールを上書き保存' })).toBeDisabled()
      expect(updateRuleBodies).toHaveLength(0)
    })

    /**
     * issue #531 受け入れ:「`sites` が条件 UI に出ていて（site が 2 つ以上の
     * ときだけ）、`?ruleId=` で開いたルールの `rule_sites` が下書きに載り、
     * 保存で往復する」。
     *
     * レジストリを 2 サイト（`default` / `site2`）にすることで
     * `<ConditionFields>` の「サイト」チップを表示させ、`rule_sites` から
     * ハイドレートされた選択を画面内で編集し、上書き保存が編集後の値を運ぶ
     * ことを確かめる。
     */
    it('サイトチップは下書きに載り、編集して上書き保存すると変更後の sites が運ばれる', async () => {
      const ruleWithTwoSites: Rule = { ...ruleFixture, sites: ['default', 'site2'] }
      const { updateRuleBodies } = stubApi({ rules: [ruleWithTwoSites], sites: ['default', 'site2'] })
      renderPage(['/search?ruleId=7'])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()

      await openSearchDetails()
      const group = await screen.findByRole('group', { name: 'サイト' })
      const defaultChip = within(group).getByRole('button', { name: 'default' })
      const site2Chip = within(group).getByRole('button', { name: 'site2' })
      // rule_sites（['default', 'site2']）がそのまま下書きに載り、両方 active。
      expect(defaultChip).toHaveAttribute('aria-pressed', 'true')
      expect(site2Chip).toHaveAttribute('aria-pressed', 'true')

      // site2 を外してから上書き保存する。
      await userEvent.click(site2Chip)
      await userEvent.click(screen.getByRole('button', { name: 'ルールを上書き保存' }))

      await waitFor(() => expect(updateRuleBodies).toHaveLength(1))
      expect(updateRuleBodies[0]?.data.sites).toEqual(['default'])
    })

    it('上書き保存で UI を持たない項目が落ちない（description / dedupe* / filenameTemplate / metadata）', async () => {
      const { updateRuleBodies } = stubApi({ rules: [ruleFixture] })
      renderPage(['/search?ruleId=7'])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'ルールを上書き保存' }))

      // `preserve` が効いていないと、条件編集 UI に出ていないこれらの項目が
      // 黙って消える（`UpdateRule` は子テーブル全置換のため）。
      await waitFor(() => expect(updateRuleBodies).toHaveLength(1))
      expect(updateRuleBodies[0]?.data).toMatchObject({
        description: 'ニュース番組をまとめて録画する',
        dedupeEnabled: true,
        dedupeThreshold: 0.8,
        dedupeWindowSeconds: 86_400,
        filenameTemplate: '{title}_{startAt}',
        metadata: { note: 'テスト用メタデータ' },
      })
      // sites はもう `preserve` 経由ではなく、ハイドレートした下書きから
      // そのまま送られる（issue #531。`buildRuleInput` の `preserve` には
      // 含まれなくなったので、上と分けて確認する）。
      expect(updateRuleBodies[0]?.data.sites).toEqual(['default'])
    })

    it('別の新しいルールとして保存（副動作）は POST を呼び、元のルールと同名にならない', async () => {
      const { createRuleBodies, updateRuleBodies } = stubApi({ rules: [ruleFixture] })
      renderPage(['/search?ruleId=7'])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: '別の新しいルールとして保存' }))

      // `rules.name` に一意制約は無いが、コピー元と意図的に別のルールであることを
      // 通常の表示だけで読めるよう、同じ名前なら `〜 のコピー` を付ける。
      await waitFor(() => expect(createRuleBodies).toHaveLength(1))
      expect(createRuleBodies[0]?.name).toBe('ニュースルール のコピー')
      expect(createRuleBodies[0]?.name).not.toBe(ruleFixture.name)

      // 副動作であって主動作（上書き）を兼ねない
      expect(updateRuleBodies).toHaveLength(0)
    })

    it('ハイドレーション後にユーザーが条件を編集しても巻き戻らない', async () => {
      const { rules } = stubApi({ rules: [ruleFixture] })
      const { queryClient } = renderPage(['/search?ruleId=7'])

      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      const input = screen.getByLabelText('テキスト条件 1 の値')
      expect(input).toHaveValue('ニュース')

      await userEvent.clear(input)
      await userEvent.type(input, '深夜')
      expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('深夜')

      // サーバー側でルールの内容が変わったあとに再フェッチされても（＝
      // sourceRule の参照が変わっても）、同じ ruleId を一度ハイドレートした
      // あとは上書きしない（ref ガードの回帰テスト）。内容を変えずに
      // invalidate するだけだと React Query の structural sharing で
      // sourceRule の参照が変わらず、effect の依存 [ruleId, sourceRule] 自体が
      // 動かないため、ガードを壊しても検知できない空虚な成功になる。
      // 実際に内容を変えてから再フェッチさせて初めて意味のある回帰テストになる。
      rules[0] = {
        ...requireValue(rules[0]),
        textMatches: [{ target: 'name', mode: 'keyword', value: 'サーバー側で変更' }],
      }
      await act(async () => {
        await queryClient.invalidateQueries()
      })

      expect(screen.getByLabelText('テキスト条件 1 の値')).toHaveValue('深夜')
    })
  })
})
