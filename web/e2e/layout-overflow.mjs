// 任意の長さの名前・識別子が、自分の枠・隣の項目・ボトムタブを壊さないことを全画面で測る。
// jsdom はレイアウトを計算しないので、ここで見る値はユニットテストでは原理的に取れない。
//
// 応答の名前（番組・局・site・置き場・ルール・シリーズ・プロファイル・エラー）を、折り返せる位置を
// 持たない長い ASCII か長い日本語へ機械的に差し替える。画面ごとに長いデータを手で書くと、
// 書き忘れた項目が判定から漏れるため。長さはストレステストの例で、仕様上の上限ではない。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs layout-overflow
//
// 合格なら exit 0、1 つでも NG なら exit 1。判定の一覧は checks/layout.md。
import {
  GetProgramReservationResponse,
  GetStorageResponseItem,
  ListCMLogosResponseItem,
  ListRecordingsResponseItem,
  ListRulesResponseItem,
  ListServicesResponseItem,
  ListTunersResponseItem,
  SearchProgramsResponseItem,
} from '../src/api/zod.ts'
import { FIXED_NOW, SITE, SITE2, apiHandler, iso, recordings as baseRecordings, services } from './design-fixtures.mjs'
import { URL_BASE, homeWatchScreen, recordingDetailScreen, screens } from './design-support.mjs'
import {
  finish,
  fontsSettled,
  installApiStubs,
  launchBrowser,
  log,
  recordingMedia,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const ng = []

// --- 長い名前への差し替え -----------------------------------------------------

/** ハイフンも空白も無く、折り返せる位置を持たない 128 文字。 */
const ASCII_TAIL = 'h264_vaapi_'.repeat(12).slice(0, 128)
const JAPANESE_TAIL = '瀬戸内海放送デジタルテレビジョン臨時サブチャンネル'.repeat(5)

/** 任意の文字列が入る項目。enum と URL はここに入れない。 */
const FREE_TEXT_KEYS = new Set([
  'title', 'serviceName', 'series', 'store', 'profile', 'keyword', 'value', 'valueKey', 'description', 'site', 'error',
])

/**
 * stretcher は応答の任意文字列を長くする関数の組を返す。元の文字列を先頭に残すので、同じ名前は
 * どの応答でも同じ長い名前になり、画面の目印（部分一致）もそのまま使える。
 */
function stretcher(tail) {
  const stretch = (value) => `${value}_${tail}`
  /** `name` は番組・局・ルール・プロファイルでは任意の文字列だが、ブレーカーでは固定の識別子。 */
  const walk = (node, path) => {
    if (Array.isArray(node)) {
      return node.map((item) => (typeof item === 'string' && path === '/api/sites' ? stretch(item) : walk(item, path)))
    }
    if (node === null || typeof node !== 'object') return node
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => {
        const free = FREE_TEXT_KEYS.has(key) || (key === 'name' && path !== '/api/breakers')
        if (key === 'encodeProfiles' && Array.isArray(value)) return [key, value.map(stretch)]
        return [key, free && typeof value === 'string' && value !== '' ? stretch(value) : walk(value, path)]
      }),
    )
  }
  /** 画面は長くした site・置き場を URL に載せて返すので、フィクスチャの名前へ戻す。 */
  const restore = (text) => text.replaceAll(`_${tail}`, '').replaceAll(encodeURIComponent(`_${tail}`), '')
  return { stretch, walk, restore }
}

/** withLongText は handler の応答を長くし、要求の側は元の名前へ戻して渡す。 */
function withLongText(handler, { walk, restore }) {
  return (request) => {
    const path = restore(request.path)
    const url = new URL(restore(request.url.href))
    return handler({ ...request, path, url, json: (body) => request.json(walk(body, path)) })
  }
}

// --- 判定 ---------------------------------------------------------------------

/**
 * inspect は 1 回のフレームで、横のはみ出しと潰れとナビゲーションの位置を読む。
 *
 * 意図した横スクロールの枠（番組表・時間軸・ドロップ表など。`overflow-x: auto | scroll`）と、省略のために
 * 切っている枠（`hidden` / `clip`）の中身は、その枠の矩形だけを見る。中身のはみ出しは枠の仕事なので。
 */
const inspect = () => {
  const TOLERANCE = 1
  const column = document.querySelector('[data-testid="app-content"]')
  if (column === null) return { missing: true }
  const describe = (el) => {
    const id = el.dataset?.testid ? `[${el.dataset.testid}]` : ''
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 24)
    return `<${el.tagName.toLowerCase()}${id}> 「${text}」`
  }
  // 閉じた `<details>` の中身にも矩形があるので、checkVisibility で描かれているものだけに絞る。
  const visible = (el, rect) =>
    rect.width > 1 && rect.height > 1 && el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })

  const problems = []
  const report = (kind, el, amount) => problems.push({ kind, el, amount: Math.round(amount) })

  /** frame は、いま見ている要素を収める枠。カード・行・ダイアログに入るたびに内側へ替わる。 */
  const visit = (el, frame) => {
    const style = getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    if (style.display !== 'contents') {
      if (style.display === 'none') return
      if (visible(el, rect)) {
        const over = Math.max(rect.right - frame.right, frame.left - rect.left)
        if (over > TOLERANCE) report('枠を越える', el, over)
        // 操作とアイコンは正方形で描く。flex の子が縮むと、名前ではなくアイコンが潰れる。
        if (el.matches('svg.lucide') && Math.abs(rect.width - rect.height) > TOLERANCE) {
          report('アイコンが潰れる', el, Math.abs(rect.width - rect.height))
        }
      }
      if (el instanceof SVGElement) return
      // ページの本文全体を切る指定（ホームの管理表示）は、名前を省略する枠ではないので中身も見る。
      const clipsX = style.overflowX !== 'visible' && el !== column && !el.matches('[data-testid="page-content"]')
      if (clipsX) {
        // 縦スクロールの枠（ダイアログ・シート）は、overflow-x を書かなくても auto になる。
        // 横に動く枠として意図したものは overflow-x-auto を明示しているので、クラスで見分ける。
        const scrolls = style.overflowX === 'auto' || style.overflowX === 'scroll'
        const intended = /\boverflow(-x)?-auto\b/.test(el.className)
        const extra = el.scrollWidth - el.clientWidth
        if (scrolls && !intended && extra > TOLERANCE) report('意図しない横スクロール', el, extra)
        if (!scrolls || intended) return
      }
      if (el.matches('li, dl, section, [role="dialog"], [role="alertdialog"]') && visible(el, rect)) {
        frame = { left: Math.max(frame.left, rect.left), right: Math.min(frame.right, rect.right) }
      }
    }
    for (const child of el.children) visit(child, frame)
  }
  const viewport = { left: 0, right: document.documentElement.clientWidth }
  const columnRect = column.getBoundingClientRect()
  for (const child of column.children) visit(child, { left: columnRect.left, right: columnRect.right })
  for (const popup of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')) {
    if (!column.contains(popup)) visit(popup, viewport)
  }
  // 同じ原因は最も内側の要素 1 つで読めるので、子孫も挙がっている要素は落とす。
  const leaves = problems.filter((p) => !problems.some((q) => q !== p && q.kind === p.kind && p.el.contains(q.el)))

  const nav = document.querySelector('[data-testid="bottom-nav"]')
  const navRect = nav?.getBoundingClientRect()
  const view = window.visualViewport
  return {
    column: column.scrollWidth - column.clientWidth,
    document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    layoutViewport: [window.innerWidth - Math.round(view.width), window.innerHeight - Math.round(view.height)],
    problems: leaves.slice(0, 6).map(({ kind, el, amount }) => `${kind} ${amount}px ${describe(el)}`),
    problemCount: leaves.length,
    nav:
      navRect === undefined || navRect.height === 0
        ? null
        : {
            inside:
              navRect.left >= view.offsetLeft - 0.5 &&
              navRect.right <= view.offsetLeft + view.width + 0.5 &&
              navRect.top >= view.offsetTop - 0.5 &&
              navRect.bottom <= view.offsetTop + view.height + 0.5,
            bottom: Math.round(navRect.bottom),
            hit: [...nav.querySelectorAll('a, button')].map((tab) => {
              const r = tab.getBoundingClientRect()
              return tab.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
            }),
          },
  }
}

/** judge は inspect の結果を NG に写す。`nav` はボトムタブが出る幅かどうか。 */
async function judge(page, label, { nav, covered = false }) {
  const r = await page.evaluate(inspect)
  if (r.missing) {
    ng.push(`${label}: 本文の列（app-content）が無い`)
    return r
  }
  if (r.column > 1) ng.push(`${label}: 本文の列が横に ${r.column}px はみ出す`)
  if (r.document > 0) ng.push(`${label}: 文書が横に ${r.document}px 動く`)
  if (r.layoutViewport.some((extra) => extra > 1)) {
    ng.push(`${label}: 表示領域の計算が広がった（幅 +${r.layoutViewport[0]}px、高さ +${r.layoutViewport[1]}px）`)
  }
  for (const problem of r.problems) ng.push(`${label}: ${problem}`)
  if (r.problemCount > r.problems.length) ng.push(`${label}: ほか ${r.problemCount - r.problems.length} 件`)
  if (nav && r.nav === null) ng.push(`${label}: ボトムタブが無い`)
  if (nav && r.nav !== null) {
    if (!r.nav.inside) ng.push(`${label}: ボトムタブが表示領域の外にある（下端 ${r.nav.bottom}px）`)
    // シートやダイアログを開いている間は、覆われていて当たらないのが正しい。
    if (!covered && r.nav.hit.some((hit) => !hit)) ng.push(`${label}: ボトムタブに押せない項目がある`)
  }
  return r
}

const settle = async (page) => {
  await fontsSettled(page)
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

// --- フィクスチャ ---------------------------------------------------------------

const PAGE_SIZE = 50
/** 同時に開くページの数。判定は互いに独立で、CPU を使い切らない範囲で並べる。 */
const CONCURRENCY = 3
const [, finishedRecording] = baseRecordings

/** pagedRecordings は 2 ページぶんの録画。長い名前の確認待ちは 2 ページ目にだけ置く。 */
function pagedRecordings() {
  return Array.from({ length: PAGE_SIZE + 20 }, (_, i) => {
    const long = i === PAGE_SIZE + 3 || i === PAGE_SIZE + 6
    const profile = long ? (i === PAGE_SIZE + 3 ? 'h264_vaapi_cmcut' : ASCII_TAIL) : 'h264'
    return {
      ...finishedRecording,
      id: 1000 + i,
      eventId: 1000 + i,
      title: `追加読み込みの録画 ${i + 1}`,
      startAt: iso(FIXED_NOW.getTime() - (i + 1) * 3_600_000),
      media: recordingMedia(1000 + i, []),
      encodedAssets: [],
      encodeProfiles: [profile],
      encodeStatus: long ? [{ profile, state: 'awaiting_review' }] : [],
      dropSummary: undefined,
    }
  })
}

const paged = pagedRecordings()

/** 録画詳細。3 つのタブすべてに、長くなる名前を 1 つ以上出す。 */
const detailRecording = {
  ...finishedRecording,
  ruleId: 1,
  source: 'rule',
  encodeProfiles: ['hevc-1080p', 'h264'],
  encodeStatus: [{ profile: 'h264', state: 'awaiting_review' }],
  cmDetection: { state: 'failed', stage: 'logo', error: 'logo detector exited' },
}

const reservationDetail = {
  id: 1,
  site: SITE,
  programId: 9001,
  source: 'rule',
  ruleId: 1,
  state: 'active',
  title: '連続テレビ小説',
  serviceName: services[0].name,
  channelType: 'GR',
  startAt: iso(FIXED_NOW.getTime() + 3_600_000),
  durationMs: 900_000,
  createdAt: iso(FIXED_NOW.getTime()),
  updatedAt: iso(FIXED_NOW.getTime()),
  series: null,
  skip: false,
  overrides: { encodeProfiles: ['hevc-1080p'], keepOriginal: 'until_encoded' },
}

const rule = {
  id: 1,
  name: '朝ドラ',
  enabled: true,
  priority: 10,
  keepOriginal: 'until_encoded',
  encodeProfiles: ['hevc-1080p'],
  textMatches: [{ target: 'name', mode: 'keyword', value: '連続テレビ小説', caseSensitive: false, negate: false }],
  createdAt: iso(FIXED_NOW.getTime()),
  updatedAt: iso(FIXED_NOW.getTime()),
}

const cmLogo = {
  networkId: services[0].networkId,
  serviceId: services[0].serviceId,
  serviceName: services[0].name,
  site: SITE,
  state: 'failed',
  recordingCount: 1,
  failedCount: 1,
  pendingCount: 0,
  lastFailureStage: 'logo',
  detectedCount: 0,
  redetectableCount: 0,
  frameRecordingId: finishedRecording.id,
}

const searchMatches = [SITE, SITE2].map((site, i) => ({
  site,
  programId: 9100 + i,
  networkId: services[0].networkId,
  serviceId: services[0].serviceId,
  startAt: iso(FIXED_NOW.getTime() + (i + 1) * 3_600_000),
  durationMs: 1_800_000,
  name: `検索結果 ${i + 1}`,
  isFree: false,
}))

/** media の置き場が 2 つ以上のときだけ、ホームと録画一覧に置き場の名前が出る。 */
const mediaStores = ['takamatsu', 'matsuyama'].map((store) => ({
  store,
  root: 'media',
  path: '/media',
  totalBytes: 1_000_000_000_000,
  usedBytes: 300_000_000_000,
  availableBytes: 700_000_000_000,
  observedAt: iso(FIXED_NOW.getTime()),
}))

/** ライブ画面は、チューナーの応答があるサイトが 2 つ以上のときだけ site の名前を出す。 */
const tuners = [
  { index: 0, name: 'PX-W3U4', types: ['GR'], isAvailable: true, isFault: false, observedAt: iso(FIXED_NOW.getTime()) },
]

/**
 * auditHandler はデザイン判定の応答に、そちらに無い画面（予約詳細・CM ロゴ・検索結果）と、
 * 名前が出る条件を満たすデータ（複数の置き場・チューナー）を足す。
 */
function auditHandler(options) {
  const base = apiHandler(options)
  return (request) => {
    const { path, json, route } = request
    if (path === '/api/storage') return json(mediaStores)
    if (/^\/api\/sites\/[^/]+\/tuners$/.test(path)) return json(tuners)
    if (path === `/api/sites/${SITE}/programs/9001/reservation`) return json(reservationDetail)
    if (path === `/api/recordings/${detailRecording.id}` && route.request().method() === 'GET') return json(detailRecording)
    if (path === '/api/rules') return json([rule])
    if (path === '/api/rules/1') return json(rule)
    if (path === '/api/cm-logos') return json([cmLogo])
    if (path === '/api/programs/search') return json(searchMatches)
    if (/\/overlaps$/.test(path)) return json({ count: 1, reservations: [reservationDetail] })
    // シリーズ表示の回ごとの行は、同じシリーズの予約が 2 件以上あるときだけ開ける。
    // フィクスチャの予約はどれもシリーズを持たないので、先頭の予約に回を 1 件足す。
    if (path === '/api/reservations') {
      const addEpisode = (list) => {
        if (list.length === 0) return list
        const first = { ...list[0], series: list[0].title }
        const next = { ...first, id: 90, programId: 9090, startAt: iso(Date.parse(first.startAt) + 86_400_000) }
        return [first, ...list.slice(1), next]
      }
      return base({ ...request, json: (body) => json(addEpisode(body)) })
    }
    return base(request)
  }
}

log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit([
  ...[...paged, detailRecording].map((r) => [r.title, ListRecordingsResponseItem, r]),
  ['reservationDetail', GetProgramReservationResponse, reservationDetail],
  ['rule', ListRulesResponseItem, rule],
  ['cmLogo', ListCMLogosResponseItem, cmLogo],
  ...searchMatches.map((m) => [m.name, SearchProgramsResponseItem, m]),
  ...mediaStores.map((root) => [`storage ${root.store}`, GetStorageResponseItem, root]),
  ...tuners.map((t) => [`tuner ${t.name}`, ListTunersResponseItem, t]),
], ng)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)

const browser = await launchBrowser(
  'chromium',
  process.env.E2E_CHROME_PATH ? { executablePath: process.env.E2E_CHROME_PATH } : undefined,
)

async function open(path, { width, height = 844, touch = false, handler, storage = {} }) {
  const context = await browser.newContext({
    viewport: { width, height }, isMobile: touch, hasTouch: touch, locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
  })
  await context.addInitScript((values) => {
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value)
  }, storage)
  const page = await context.newPage()
  page.on('pageerror', (error) => ng.push(`pageerror ${path} ${width}px: ${error.message}`))
  await page.clock.setFixedTime(FIXED_NOW)
  await installApiStubs(page, handler, { containOverflow: true })
  await page.goto(URL_BASE + path, { waitUntil: 'domcontentloaded' })
  return { context, page }
}

// --- ① 判定そのものが、はみ出しを見つけられること -------------------------------
//
// 本文の列は clip されているので、documentElement を見るだけの判定は常に緑になる。
log('\n=== ① わざと壊した要素を、判定が見つける ===')
{
  const { context, page } = await open('/recordings', { width: 390, touch: true, handler: apiHandler() })
  await page.getByTestId('recording-row-metadata').first().waitFor({ timeout: 15_000 })
  await settle(page)
  const clean = await page.evaluate(inspect)
  await page.evaluate(() => {
    const wide = document.createElement('div')
    wide.textContent = 'わざと広げた要素'
    wide.style.cssText = 'width: 600px'
    document.querySelector('[data-testid="page-content"]').append(wide)
  })
  const broken = await page.evaluate(inspect)
  log(`  列 ${clean.column} → ${broken.column}px、指摘 ${clean.problemCount} → ${broken.problemCount} 件`)
  if (!(broken.column >= 200) || !broken.problems.some((p) => p.includes('わざと広げた要素'))) {
    ng.push('① 600px の要素を足しても判定が見つけない')
  }
  if (broken.document !== 0 || broken.nav?.inside !== true) {
    ng.push(`① 本文の列がはみ出しを止めていない（文書 +${broken.document}px、タブの下端 ${broken.nav?.bottom}px）`)
  }
  await context.close()
}

// --- ② 全画面 × 長い名前 -------------------------------------------------------
log('\n=== ② 全画面を長い名前で開き、幅を変えて測る ===')
/** 開いて測る面。ページの列の外（ポータル）に描かれるので、列の判定だけでは見えない。 */
const deleteRuleDialog = {
  name: '削除の確認',
  open: async (page) => {
    await page.getByRole('button', { name: /のその他の操作$/ }).first().click()
    await page.getByRole('menuitem', { name: '削除' }).click()
    await page.getByRole('alertdialog').waitFor()
  },
}
const deleteLabelRuleDialog = {
  name: '分類ルールの削除の確認',
  open: async (page) => {
    await page.getByRole('button', { name: '削除', exact: true }).first().click()
    await page.getByRole('dialog').waitFor()
  },
}
const filterPanel = {
  name: '絞り込み',
  open: async (page) => {
    await page.getByRole('button', { name: /^絞り込み/ }).click()
    await page.getByRole('dialog').getByText('チャンネル', { exact: true }).first().waitFor()
  },
}
const programDialog = {
  name: '番組の操作',
  open: async (page) => {
    await page.getByRole('button', { name: /連続テレビ小説/ }).first().click()
    await page.getByTestId('program-dialog-panel').waitFor()
  },
}
const targets = [
  homeWatchScreen,
  ...screens
    .filter(({ name }) => name !== 'search')
    .map((screen) => {
      if (screen.name === 'rules') return { ...screen, overlay: deleteRuleDialog }
      if (screen.name === 'series') return { ...screen, overlay: deleteLabelRuleDialog }
      // 予約一覧の並びの既定はシリーズなので、時刻順は指定して開く。
      if (screen.name === 'reservations') {
        return { ...screen, wait: '[data-testid="reservation-secondary"]', storage: { 'rokuban:reservations:group': 'time' } }
      }
      return screen
    }),
  {
    name: 'search',
    path: '/search?ruleId=1',
    wait: 'text=の条件を編集中です',
    prepare: async (page) => {
      await page.getByRole('button', { name: '検索', exact: true }).click()
      await page.getByTestId('search-results').waitFor()
    },
  },
  {
    name: 'programs-grid',
    path: '/programs?view=grid',
    wait: 'button[data-program-id], [data-testid="program-grid-now-line"]',
    // 番組表は広い幅だけの画面で、狭い幅では番組リストになる。
    minWidth: 1024,
    overlay: programDialog,
  },
  { ...recordingDetailScreen, tabs: ['版', '記録', '番組'] },
  { name: 'reservation-detail', path: `/reservations/${SITE}/9001`, wait: 'text=エンコードと保持' },
  {
    name: 'reservations-series',
    path: '/reservations',
    wait: 'text=容量不足',
    storage: { 'rokuban:reservations:group': 'series' },
    // 回ごとの行は、開くまで描かれない。
    prepare: async (page) => {
      const toggles = page.getByRole('button', { name: /の予約を開く$/ })
      await toggles.first().waitFor()
      // 押しても開かない行があると終わらないので、初めの件数だけ押して、残りは失敗として報告する。
      for (let left = await toggles.count(); left > 0; left--) await toggles.first().click()
      const closed = await toggles.count()
      if (closed > 0) throw new Error(`押しても開かない予約の行が ${closed} 件ある`)
      await page.getByRole('list', { name: /の予約$/ }).first().waitFor()
    },
  },
  { name: 'recordings-list', path: '/recordings', wait: 'text=録画中', storage: { 'rokuban:recordings:view': 'list' }, overlay: filterPanel },
  { name: 'cm-logos', path: '/cm-logos', wait: 'text=直す →' },
  { name: 'cm-logo-station', path: `/cm-logos/${cmLogo.networkId}/${cmLogo.serviceId}`, wait: 'text=高度な操作' },
]

/** ASCII は全部の幅で測る。日本語は文字ごとに折れるので、最も狭い幅だけで足りる。 */
const PASSES = [
  { kind: 'ASCII', tail: ASCII_TAIL, touch: true, widths: [360, 390, 767] },
  { kind: 'ASCII', tail: ASCII_TAIL, touch: false, widths: [768, 1023, 1024, 1280] },
  { kind: '日本語', tail: JAPANESE_TAIL, touch: true, widths: [360] },
]

async function audit(target, { kind, tail, touch, widths }) {
  const handler = withLongText(auditHandler({ multiSite: true, extraRecording: true, withBreaker: true }), stretcher(tail))
  const { context, page } = await open(target.path, { width: widths[0], touch, handler, storage: target.storage })
  const label = (width, part = '') => `② ${kind} ${target.name}${part && `/${part}`} ${width}px`
  try {
    await page.locator(target.wait).first().waitFor({ timeout: 15_000 })
    await target.prepare?.(page)
    await settle(page)
    for (const width of widths) {
      await page.setViewportSize({ width, height: 844 })
      await settle(page)
      await judge(page, label(width), { nav: width < 768 })
      for (const tab of target.tabs ?? []) {
        await page.getByRole('tab', { name: tab, exact: true }).click()
        await settle(page)
        await judge(page, label(width, tab), { nav: width < 768 })
      }
    }
    if (target.overlay) {
      const width = widths[0]
      await page.setViewportSize({ width, height: 844 })
      await target.overlay.open(page)
      await settle(page)
      await judge(page, label(width, target.overlay.name), { nav: width < 768, covered: true })
    }
  } catch (error) {
    ng.push(`${label(widths[0])}: 操作が進まない（${error.message.split('\n')[0]}）`)
  }
  await context.close()
}

const queue = PASSES.flatMap((pass) =>
  targets
    .map((target) => [target, { ...pass, widths: pass.widths.filter((width) => width >= (target.minWidth ?? 0)) }])
    .filter(([, { widths }]) => widths.length > 0),
)
const total = queue.length
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) await audit(...next)
  }),
)
log(`  ${targets.length} 画面、${total} 回開いて NG ${ng.length} 件`)

// --- ③ 追加読み込み・再取得・画面の往復 -------------------------------------------
//
// 初期表示では長い名前が無く、後から届いた 1 件だけが長い。
log('\n=== ③ 後から届いた長い名前で、ボトムタブが動かない ===')
for (const [view, width] of [['card', 393], ['list', 360]]) {
  const label = `③ ${view} ${width}px`
  const requests = []
  const base = apiHandler()
  const handler = (request) => {
    if (request.path !== '/api/recordings' || request.url.searchParams.has('status')) return base(request)
    const before = request.url.searchParams.get('before')
    requests.push(before)
    const rest = before === null ? paged : paged.filter((r) => Date.parse(r.startAt) < Date.parse(before))
    return request.json(rest.slice(0, PAGE_SIZE))
  }
  const { context, page } = await open('/recordings', {
    width, height: 852, touch: true, handler, storage: { 'rokuban:recordings:view': view },
  })
  try {
    await page.getByText(paged[0].title, { exact: true }).waitFor({ timeout: 15_000 })
    await settle(page)
    await judge(page, `${label} 初期表示`, { nav: true })

    const last = page.getByText(paged.at(-1).title, { exact: true })
    for (let i = 0; i < 40 && (await last.count()) === 0; i++) {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      await page.waitForTimeout(100)
    }
    if ((await last.count()) === 0) ng.push(`${label}: 2 ページ目が読み込まれない（要求 ${requests.length} 回）`)
    await settle(page)
    await judge(page, `${label} 追加読み込みの後`, { nav: true })

    await page.evaluate(() => window.scrollBy(0, -400))
    await settle(page)
    const back = await judge(page, `${label} 少し上へ戻した後`, { nav: true })
    log(`  ${label}: タブの下端 ${back.nav?.bottom}px / 852px`)

    const link = page.getByRole('link', { name: paged[PAGE_SIZE + 3].title })
    await link.scrollIntoViewIfNeeded()
    const scrollBefore = await page.evaluate(() => Math.round(window.scrollY))
    await link.click()
    await page.waitForURL('**/recordings/*')
    await page.goBack()
    await last.waitFor({ state: 'attached', timeout: 15_000 })
    await settle(page)
    await judge(page, `${label} 詳細から戻った後`, { nav: true })
    const scrollAfter = await page.evaluate(() => Math.round(window.scrollY))
    log(`  ${label}: 戻る前後のスクロール位置 ${scrollBefore} → ${scrollAfter}`)
    if (Math.abs(scrollAfter - scrollBefore) > 100) ng.push(`${label}: 詳細から戻るとスクロール位置が ${scrollBefore} → ${scrollAfter} に動く`)

    await page.getByTestId('bottom-nav').getByRole('link', { name: '番組' }).click()
    const moved = await page.waitForURL('**/programs*', { timeout: 10_000 }).then(() => true).catch(() => false)
    if (!moved) ng.push(`${label}: 追加読み込みの後、ボトムタブの「番組」で移れない`)
  } catch (error) {
    ng.push(`${label}: 操作が進まない（${error.message.split('\n')[0]}）`)
  }
  await context.close()
}

// --- ④ 文字を大きくしたとき -------------------------------------------------------
log('\n=== ④ 文字を 1.3 倍にした一覧 ===')
{
  const long = stretcher(ASCII_TAIL)
  const names = ['recordings', 'reservations', 'reservations-series', 'rules', 'series']
  for (const target of targets.filter(({ name }) => names.includes(name))) {
    const handler = withLongText(auditHandler({ multiSite: true, extraRecording: true }), long)
    const { context, page } = await open(target.path, { width: 360, touch: true, handler, storage: target.storage })
    const label = `④ ${target.name} 360px 文字 1.3 倍`
    try {
      await page.locator(target.wait).first().waitFor({ timeout: 15_000 })
      await target.prepare?.(page)
      await page.addStyleTag({ content: 'html { font-size: 130% }' })
      await settle(page)
      await judge(page, label, { nav: true })
    } catch (error) {
      ng.push(`${label}: 操作が進まない（${error.message.split('\n')[0]}）`)
    }
    await context.close()
  }
}

// --- ⑤ チャンネル選択の補助ラベル -----------------------------------------------
//
// 同じ名前の局は補助ラベルでしか見分けられず、行を押すと選択が切り替わるだけなので、全文が行に
// 出ていなければならない。②の長い名前は同名の局を作らず、補助ラベルが出ないので、別に測る。
log('\n=== ⑤ 同名の局の補助ラベルが全文読める ===')

/** twin は地上波の 1 局。`id` は `networkId * 100000 + serviceId`。 */
const twin = (networkId, serviceId, name, remoteControlKeyId, channel, hasPrograms = true) => ({
  id: networkId * 100000 + serviceId,
  networkId,
  serviceId,
  name,
  channelType: 'GR',
  channel,
  remoteControlKeyId,
  hasLogoData: false,
  hasPrograms,
})

const LONG_NAME = ASCII_TAIL
const twins = [
  // 3 桁番号で見分かれる組。
  twin(32736, 1024, 'NHK総合', 1, '27'),
  twin(32736, 1025, 'NHK総合', 1, '27', false),
  // 3 桁番号も物理チャンネルも同じで、局 ID まで使う組。
  twin(32737, 1024, 'テレビ大阪', 1, '27'),
  twin(32738, 1024, 'テレビ大阪', 1, '27'),
  // 局名も補助ラベル（中の物理チャンネル）も折り返せない 128 文字の組。
  twin(32739, 1024, LONG_NAME, 3, ASCII_TAIL),
  twin(32740, 1024, LONG_NAME, 3, ASCII_TAIL),
]

/**
 * `short` は普通の長さの局名で、切れてはならない。`oneLine` は行に余白がある組で、局名と補助ラベルが
 * 同じ行に並ぶ。局 ID まで付く補助ラベルは、次の行へ送られてよい。
 */
const twinRows = [
  { name: 'NHK総合', secondary: '地上波 011', short: true, oneLine: true },
  { name: 'NHK総合', secondary: '地上波 012 ・ 番組なし', short: true, oneLine: true },
  { name: 'テレビ大阪', secondary: '地上波 011 ・ 27 ・ #3273701024', short: true },
  { name: 'テレビ大阪', secondary: '地上波 011 ・ 27 ・ #3273801024', short: true },
  { name: LONG_NAME, secondary: `地上波 031 ・ ${ASCII_TAIL} ・ #3273901024`, short: false },
  { name: LONG_NAME, secondary: `地上波 031 ・ ${ASCII_TAIL} ・ #3274001024`, short: false },
]

await validateFixturesOrExit(twins.map((s) => [`twin ${s.id}`, ListServicesResponseItem, s]), ng)

/** measureRow は選択肢の 1 行の中で、局名・補助ラベル・チェックの枠・番号がどう描かれたかを読む。 */
const measureRow = (row, { name, secondary }) => {
  const leaf = (text) => [...row.querySelectorAll('span')].find((s) => s.children.length === 0 && s.textContent === text)
  const measure = (el) => {
    const r = el.getBoundingClientRect()
    return {
      top: r.top,
      bottom: r.bottom,
      right: r.right,
      width: Math.round(r.width),
      lines: Math.round(r.height / parseFloat(getComputedStyle(el).lineHeight)),
      cut: el.scrollWidth > el.clientWidth,
    }
  }
  const [box, badge] = row.children
  return {
    row: { right: row.getBoundingClientRect().right, overflow: row.scrollWidth - row.clientWidth },
    box: [box.getBoundingClientRect().width, box.getBoundingClientRect().height],
    badge: measure(badge),
    name: measure(leaf(name)),
    secondary: measure(leaf(secondary)),
  }
}

for (const [width, touch] of [[360, true], [1280, false]]) {
  const base = apiHandler()
  const handler = (request) =>
    request.path === `/api/sites/${SITE}/services` ? request.json(twins) : base(request)
  const { context, page } = await open('/recordings', { width, touch, handler })
  try {
    await page.getByRole('button', { name: /^絞り込み/ }).click()
    await page.getByRole('button', { name: /^チャンネル/ }).click()
    await page.getByRole('checkbox', { name: /番組なし/ }).waitFor()
    await settle(page)
    await judge(page, `⑤ チャンネル選択 ${width}px`, { nav: width < 768, covered: true })
    for (const expected of twinRows) {
      const tag = expected.short ? `${expected.name} / ${expected.secondary}` : `128 文字 ${expected.secondary.slice(-11)}`
      const label = `⑤ ${width}px ${tag}`
      const row = page.getByRole('checkbox').filter({ has: page.getByText(expected.secondary, { exact: true }) })
      const m = await row.evaluate(measureRow, expected)
      log(`  ${label}: 局名 ${m.name.width}px ${m.name.lines} 行${m.name.cut ? '（省略）' : ''}、補助ラベル ${m.secondary.width}px ${m.secondary.lines} 行`)
      if (m.secondary.cut || m.secondary.right > m.row.right + 1) ng.push(`${label}: 補助ラベルの全文が読めない`)
      if (m.row.overflow > 1) ng.push(`${label}: 行の中身が ${m.row.overflow}px はみ出す`)
      if (m.box[0] !== 16 || m.box[1] !== 16) ng.push(`${label}: チェックの枠が ${m.box.join('×')}px に潰れる`)
      if (m.badge.cut || m.badge.lines !== 1) ng.push(`${label}: リモコン番号が潰れる`)
      // 省略してよいのは 128 文字の局名だけ。その場合も見分けられる幅を残す。
      if (m.name.width < 100 && m.name.cut) ng.push(`${label}: 局名が ${m.name.width}px しか残らない`)
      if (expected.short && m.name.cut) ng.push(`${label}: 局名が切れる`)
      const sameLine = m.name.top < m.secondary.bottom && m.secondary.top < m.name.bottom
      if (expected.oneLine && (!sameLine || m.secondary.lines !== 1)) {
        ng.push(`${label}: 局名と補助ラベルが 1 行に並ばない`)
      }
    }
  } catch (error) {
    ng.push(`⑤ ${width}px: 操作が進まない（${error.message.split('\n')[0]}）`)
  }
  await context.close()
}

await finish(ng, browser)
