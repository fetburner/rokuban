// 検索画面（SearchPage）のテストが共有する API スタブ・番組 fixture・描画ヘルパー。
// 固定時刻と localStorage の掃除もここで登録し、検索画面の各スイートが同じ境界を保つ
// （`recording-detail-page.tsx` と同じ形）。スイートごとに分かれるのは検査の主張であり、
// fixture の定義は 1 か所に置く。
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, vi } from 'vitest'
import { requireValue } from '@/test/require-value'

import type {
  CapacityPreviewRequest,
  CapacityOverage,
  Program,
  ProgramSearchRequest,
  Reservation,
  Rule,
  RuleInput,
  Service,
} from '@/api/generated'
import { SearchPage } from '@/pages/search'
import { renderInRouter } from '@/test/router'

const services: Service[] = [
  {
    id: 3273601024,
    networkId: 32736,
    serviceId: 1024,
    name: 'NHK総合',
    channelType: 'GR',
    channel: '27',
    remoteControlKeyId: 1,
    hasLogoData: false,
    hasPrograms: true,
  },
  {
    id: 3273701032,
    networkId: 32737,
    serviceId: 1032,
    name: 'NHKEテレ',
    channelType: 'GR',
    channel: '26',
    remoteControlKeyId: 2,
    hasLogoData: false,
    hasPrograms: true,
  },
]

export const origin = new Date('2026-07-29T12:00:00Z').getTime()

/** 固定時刻と相対 fixture で検索・プレビュー条件を決定的にする。 */
beforeEach(() => {
  vi.setSystemTime(origin)
})
afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
})

export function program(programId: number, serviceId: number, name: string): Program {
  const startAt = origin + programId * 3_600_000
  return {
    programId,
    networkId: 32736,
    serviceId,
    eventId: programId,
    startAt: new Date(startAt).toISOString(),
    endAt: new Date(startAt + 1_800_000).toISOString(),
    durationMs: 1_800_000,
    name,
    description: '',
    genres: [0],
    isFree: true,
  }
}

/** 30 件（pageSize）を超えるように詰め物を入れる。「さらに表示」の検証用。 */
const filler = Array.from({ length: 35 }, (_, i) => program(i + 1, 1024, `番組 ${i + 1}`))
export const news = program(100, 1024, 'ニュース7')
const drama = program(101, 1032, '深夜ドラマ')
const allPrograms = [...filler, news, drama]

/**
 * ruleFixture は `?ruleId=7` で開くルール。条件は `news`（'ニュース7'）だけに
 * 当たるキーワード 1 つ（ハイドレーション後の自動検索が正しく動くことの検証用）。
 *
 * `description` / `dedupe*` / `filenameTemplate` / `metadata` は
 * どれも `ConditionFields` に UI が無い項目。上書き保存で `buildRuleInput` の
 * `preserve` が効いていることを確認する（＝ `PATCH` の本文からこれらが
 * 落ちていないこと）ため、あえて意味のある値を入れておく。
 *
 * `sites: ['default']` は単一サイト構成（この fixture のレジストリは
 * `default` だけ）での往復を確かめる --- `<ConditionFields>` のサイトチップは
 * レジストリと下書きの和集合が 2 つ以上のときだけ出る。この fixture は下書きも
 * `['default']` なので和集合は 1 つでチップは出ないが、
 * ハイドレーション（`conditionsToDraft`）と保存（`buildSearchRequest`）は
 * チップの有無に関わらず `sites` をそのまま運ぶ（issue #531）。
 */
export const ruleFixture: Rule = {
  id: 7,
  name: 'ニュースルール',
  description: 'ニュース番組をまとめて録画する',
  enabled: true,
  priority: 20,
  keepOriginal: 'always',
  encodeProfiles: [],
  textMatches: [{ target: 'name', mode: 'keyword', value: 'ニュース' }],
  dedupeEnabled: true,
  dedupeThreshold: 0.8,
  dedupeWindowSeconds: 86_400,
  filenameTemplate: '{title}_{startAt}',
  metadata: { note: 'テスト用メタデータ' },
  sites: ['default'],
  createdAt: new Date(origin).toISOString(),
  updatedAt: new Date(origin).toISOString(),
}

/**
 * invalidRegexMessage はサーバーが不正な ARE に付ける 400 の本文
 * （internal/api/search.go の `searchRegexError` と同じ形）。
 */
export const invalidRegexMessage =
  'invalid regex "(" (POSIX ARE; lookbehind is not supported): ERROR: invalid regular expression: parentheses () not balanced'

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * stubApi は検索を実際に評価するスタブを立てる。
 *
 * 条件を無視して固定の結果を返すスタブにすると、「条件を入れると結果が変わる」
 * という画面の主張をテストが検証できない（フォームが値をリクエストに載せていなくても
 * 通ってしまう）。そこでキーワード・ジャンル・サービス・無料の 4 次元だけ
 * ミニ実装し、不正な正規表現はサーバーと同じ 400 を返す。
 *
 * `rules` はルール API（`GET /api/rules/{id}` / `POST /api/rules` /
 * `PATCH /api/rules/{id}`）のスタブが参照する初期データ。作成・上書きした
 * ルールはここに積まれる（`createRuleBodies` / `updateRuleBodies` で
 * リクエスト本体そのものも検証できる）。`PATCH` は `rules` 配列も更新するので、
 * 同じテスト内で連続保存したときの挙動（例: 上書き後に再取得した内容）も追える。
 */
export function stubApi(options?: {
  rules?: Rule[]
  capacityPreviewOverages?: CapacityOverage[]
  capacityPreviewError?: boolean
  holdCapacityPreview?: boolean
  /**
   * `allPrograms` に無い番組を検索・詳細取得の対象に足す（終了未定番組
   * `durationMs = 0` を混ぜるテストなど）。`allPrograms` 自体を変えると既存
   * テストの件数の期待値が全部ずれるため、影響を局所化する。
   */
  extraPrograms?: Program[]
  /**
   * `GET /api/sites` の応答（既定 `['default']`）。**先頭は常に `'default'`
   * のままにすること** --- 検索結果の詳細取得パス（`/api/sites/default/...`）は
   * このスタブの他の分岐に既に決め打ちされている。2 つ目以降を足すのは
   * `<ConditionFields>` のサイトチップ（レジストリと下書きの和集合が
   * 2 つ以上で出る）と
   * `sites` の往復を確かめるテスト用（issue #531）。追加した site の
   * `/services` は `services` フィクスチャをそのまま返す。
   */
  sites?: string[]
  /** GET /api/sites を先頭から指定回数だけ失敗させる。 */
  sitesFailures?: number
  holdSites?: boolean
  /** `/api/reservations/schedule` の初期値。配列はテストから変更できる。 */
  reservations?: Reservation[]
  /** `/api/reservations/schedule` を先頭から指定回数だけ失敗させる。 */
  reservationsFailures?: number
}) {
  const searchBodies: ProgramSearchRequest[] = []
  const createRuleBodies: RuleInput[] = []
  const updateRuleBodies: { id: number; data: RuleInput }[] = []
  const programs = [...allPrograms, ...(options?.extraPrograms ?? [])]
  // 検索結果から番組詳細 GET が発生していないことを実測するための記録
  // （`pages/search.tsx` の N+1 回帰テストで使う）。
  const programDetailRequests: number[] = []
  const rules = options?.rules ? [...options.rules] : []
  const capacityPreviewRequests: CapacityPreviewRequest[] = []
  const pendingCapacityPreviews: (() => void)[] = []
  const registrySites = options?.sites ?? ['default']
  const reservations = options?.reservations ?? []
  let remainingSitesFailures = options?.sitesFailures ?? 0
  let remainingReservationsFailures = options?.reservationsFailures ?? 0

  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const method = init?.method ?? 'GET'

    // 条件フォームのサービス選択肢は全 site から作る（issue #290）ので、
    // 単一サイト構成でも `GET /api/sites` を経由する。
    if (url.pathname === '/api/sites') {
      if (options?.holdSites) return new Promise<Response>(() => {})
      if (remainingSitesFailures-- > 0) {
        return Promise.resolve(jsonResponse({ error: 'registry down' }, 500))
      }
      return Promise.resolve(jsonResponse(registrySites))
    }

    const servicesMatch = /^\/api\/sites\/([^/]+)\/services$/.exec(url.pathname)
    if (servicesMatch && registrySites.includes(requireValue(servicesMatch[1]))) {
      return Promise.resolve(jsonResponse(services))
    }

    if (url.pathname === '/api/encode-profiles') {
      return Promise.resolve(jsonResponse([]))
    }

    if (url.pathname === '/api/reservations/schedule') {
      if (remainingReservationsFailures > 0) {
        remainingReservationsFailures--
        return Promise.resolve(jsonResponse({ error: 'reservations unavailable' }, 500))
      }
      return Promise.resolve(jsonResponse(reservations))
    }

    const intent = /^\/api\/sites\/([^/]+)\/programs\/(\d+)\/intent$/.exec(url.pathname)
    if (intent && (method === 'PUT' || method === 'DELETE')) {
      return Promise.resolve(new Response(null, { status: 204 }))
    }

    if (url.pathname === '/api/capacity/preview' && method === 'POST') {
      capacityPreviewRequests.push(JSON.parse(String(init?.body ?? '{}')) as CapacityPreviewRequest)
      if (options?.capacityPreviewError) {
        return Promise.resolve(jsonResponse({ error: 'capacity preview unavailable' }, 500))
      }
      const preview = options?.capacityPreviewOverages ?? []
      if (options?.holdCapacityPreview) {
        return new Promise<Response>((resolve) => {
          pendingCapacityPreviews.push(() => resolve(jsonResponse(preview)))
        })
      }
      return Promise.resolve(jsonResponse(preview))
    }

    const ruleDetail = /^\/api\/rules\/(\d+)$/.exec(url.pathname)
    if (ruleDetail && method === 'GET') {
      const found = rules.find((r) => r.id === Number(ruleDetail[1]))
      return Promise.resolve(
        found ? jsonResponse(found) : jsonResponse({ error: 'rule not found' }, 404),
      )
    }

    if (ruleDetail && method === 'PATCH') {
      const id = Number(ruleDetail[1])
      const idx = rules.findIndex((r) => r.id === id)
      if (idx === -1) return Promise.resolve(jsonResponse({ error: 'rule not found' }, 404))
      const body = JSON.parse(String(init?.body ?? '{}')) as RuleInput
      updateRuleBodies.push({ id, data: body })
      const originalRule = rules[idx]
      if (!originalRule) return Promise.resolve(jsonResponse({ error: 'rule not found' }, 404))
      const updated: Rule = {
        ...originalRule,
        ...body,
        id,
        updatedAt: new Date().toISOString(),
      }
      rules[idx] = updated
      return Promise.resolve(jsonResponse(updated))
    }

    if (url.pathname === '/api/rules' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as RuleInput
      createRuleBodies.push(body)
      const created: Rule = {
        ...body,
        id: 900 + createRuleBodies.length,
        enabled: body.enabled ?? true,
        priority: body.priority ?? 10,
        keepOriginal: body.keepOriginal ?? 'always',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      rules.push(created)
      return Promise.resolve(jsonResponse(created, 201))
    }

    const detail = /^\/api\/sites\/default\/programs\/(\d+)$/.exec(url.pathname)
    if (detail) {
      programDetailRequests.push(Number(detail[1]))
      const found = programs.find((p) => p.programId === Number(detail[1]))
      return Promise.resolve(found ? jsonResponse(found) : jsonResponse({ error: 'not found' }, 404))
    }

    if (url.pathname === '/api/programs/search') {
      const body = JSON.parse(String(init?.body ?? '{}')) as ProgramSearchRequest
      searchBodies.push(body)

      for (const match of body.textMatches ?? []) {
        if (match.mode === 'regex' && match.value === '(') {
          return Promise.resolve(jsonResponse({ error: invalidRegexMessage }, 400))
        }
        // EPG のローリングウィンドウから抜けた番組が結果に残る状況の再現。
        // 検索結果に表示用の番組情報が含まれることを確認するための行。
        if (match.value === '幽霊')
          return Promise.resolve(
            jsonResponse([
              {
                site: 'default',
                programId: 999,
                networkId: 32736,
                serviceId: 1024,
                startAt: new Date(origin).toISOString(),
                durationMs: 1_800_000,
                name: '幽霊',
                isFree: true,
              },
            ]),
          )
      }

      const matched = programs.filter((p) => {
        for (const match of body.textMatches ?? []) {
          const haystack = match.target === 'name' ? p.name : p.description
          const hit =
            match.mode === 'regex'
              ? new RegExp(match.value, match.caseSensitive === true ? '' : 'i').test(haystack)
              : haystack.toLowerCase().includes(match.value.toLowerCase())
          if (hit === (match.negate === true)) return false
        }
        if (body.genres !== undefined && !body.genres.some((g) => p.genres.includes(g))) {
          return false
        }
        if (
          body.services !== undefined &&
          !body.services.some((s) => s.serviceId === p.serviceId && s.networkId === p.networkId)
        ) {
          return false
        }
        if (body.isFree !== undefined && body.isFree !== null && body.isFree !== p.isFree) {
          return false
        }
        return true
      })

      return Promise.resolve(
        jsonResponse(
          matched
            .map((p) => p.programId)
            .sort((a, b) => a - b)
            .map((programId) => {
              const p = programs.find((program) => program.programId === programId)
              if (p === undefined) throw new Error(`unknown fixture program ${programId}`)
              return {
                site: 'default',
                programId: p.programId,
                networkId: p.networkId,
                serviceId: p.serviceId,
                startAt: p.startAt,
                durationMs: p.durationMs,
                name: p.name,
                isFree: p.isFree,
              }
            }),
        ),
      )
    }

    throw new Error(`unexpected fetch: ${url.pathname}`)
  })

  globalThis.fetch = fetchMock as unknown as typeof fetch
  return {
    fetchMock,
    searchBodies,
    createRuleBodies,
    updateRuleBodies,
    rules,
    programDetailRequests,
    capacityPreviewRequests,
    /** 未解決の容量プレビュー要求数（pending 表示の判定用）。 */
    unresolvedCapacityPreviews: () => pendingCapacityPreviews.length,
  }
}

/**
 * renderPage は SearchPage をルーター（+ QueryClient + ToastProvider）の中で描く。
 * `useSearch` / `useNavigate` はルーターの外では描けないため、既存テストも含めて
 * すべて `renderInRouter` 経由にする。
 */
export function renderPage(initialEntries: string[] = ['/search']) {
  return renderInRouter(<SearchPage />, { path: '/search', initialEntries })
}

/**
 * addKeyword はテキスト条件の 1 行目に値を入れる（既存の唯一の条件として使う
 * ヘルパー。2 行目以降を足すテストは別に「条件を追加」を明示的に押す）。
 *
 * 1 行目は「条件を追加」を押さなくても常に編集できる（issue #305）ため、
 * ここでボタンを押す必要は無い --- 押すと 2 行目が増えてしまい、その 2 行目
 * の値が空のまま `draftError` に落ちて検索できなくなる。ルーター経由の描画
 * （`renderInRouter`）は初回マッチの解決が非同期なので、`render` 直後の同期
 * `getByLabelText` は「まだ何も描かれていない」瞬間を掴みうる。ここで
 * `findByLabelText` にしておけば、呼び出し側で毎回 `findByRole` を先に
 * 挟まなくても安全に使える。
 */
export async function addKeyword(value: string, mode: '正規表現' | 'キーワード' = 'キーワード') {
  if (mode === '正規表現') {
    await userEvent.selectOptions(
      await screen.findByLabelText('テキスト条件 1 のモード'),
      '正規表現',
    )
  }
  await userEvent.type(await screen.findByLabelText('テキスト条件 1 の値'), value)
}

/**
 * 検索画面の詳細条件をテストで操作するときだけ開く。検索画面の初期状態は
 * 折りたたみなので、サービス・ジャンル・時間帯などを触る既存テストはこの
 * ヘルパーを通してから要素を探す。
 *
 * **開いている状態を先に見て、開いていれば何もしない。** トグルのアクセシブル
 * 名は開閉で変わる（閉: `詳細条件を表示` / 開: `詳細条件を閉じる`）ため、閉じた
 * 名前だけで `findByRole` すると、既に開いている状態では見つからずタイムアウト
 * する（＝冪等ガードとして機能していなかった。レビュー指摘）。両方の名前に
 * 当たる 1 つの問い合わせにしてから状態を見る。
 *
 * 名前は正規表現で引く。件数（issue #685）が入ると閉じた名前は
 * `詳細条件を表示（2件）` のように変わるため、完全一致だと件数付きの状態を
 * 見失う。
 */
export async function openSearchDetails() {
  const toggle = await screen.findByRole('button', { name: /^詳細条件を(表示|閉じる)/ })
  if (toggle.getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle)
}

export async function waitForServiceChip() {
  await openSearchDetails()
  return screen.findByRole('button', { name: 'NHK総合' })
}
