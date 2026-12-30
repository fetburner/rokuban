// 録画詳細の面積配分を実ブラウザで測る（issue #1049）。
//
// レイアウト・viewport 内への収まりは jsdom では測れないため、実装前にこの判定を
// 追加して旧画面で落ちることを確かめる。desktop ではシリーズ棚が映像の下の右列に
// あり、本文全体が映像の上限幅に揃っていることも測る。典型例（完了・エンコード済み・チャプターと
// CM 検出あり・シリーズとルールあり・ドロップなし）を 3 種の desktop viewport と
// smartphone で開き、シリーズ無し録画も別に開く。
//
// シリーズ棚（40 本のシリーズ。issue #2529）は、スクロール領域への収まり、縁での次のページの読み込み、
// 上に足したときの位置の維持、古い回を開いたときの位置を測る。棚の判定は既定で Chromium、
// `E2E_BROWSER=webkit` で WebKit で回す（診断モード。自前の補正（`overflow-anchor: none` の下での scrollTop の補正）が両エンジンで同じに効くことを確かめる）。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4188 --strictPort &
//   E2E_URL=http://localhost:4188 E2E_SHOT_DIR=/tmp/recording-detail-shots \
//     node e2e/run.mjs recording-detail-layout

import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { ListRecordingDropStatsResponseItem, ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  installServerEvents,
  launchBrowser,
  log,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
  recordingMedia,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const EVIDENCE_DIR = process.env.E2E_SHOT_DIR
if (EVIDENCE_DIR) mkdirSync(EVIDENCE_DIR, { recursive: true })
const ng = []

// 判定フィクスチャ。判定側で値を実装から import しない。
const recording = {
  id: 1,
  site: 'default',
  ruleId: 5,
  source: 'rule',
  serviceName: 'ＮＨＫ総合１・岡山',
  channelType: 'GR',
  channel: '27',
  networkId: 32678,
  serviceId: 5168,
  eventId: 1,
  title: 'ニュース７',
  description: '国内外の主要なニュースを、現場からの中継や解説を交えて詳しくお伝えします。気象情報もあります。キャスターは山田太郎、佐藤花子です。',
  series: 'ニュース７',
  startAt: '2026-09-30T10:00:00.000Z',
  startedAt: '2026-09-30T09:59:30.000Z',
  endedAt: '2026-09-30T10:30:30.000Z',
  durationMs: 1_800_000,
  status: 'finished',
  keepOriginal: 'always',
  media: recordingMedia(1, ['h264-720p', 'h264-cut']), cmDetection: { state: 'detected', ranges: [] },
  sizeBytes: 3_200_000_000,
  encodedAssets: [
    { profile: 'h264-720p', sizeBytes: 572_000_000 },
    { profile: 'h264-cut', cut: true, sizeBytes: 450_000_000 },
  ],
  encodeProfiles: ['h264-720p', 'h264-cut'],
  createdAt: '2026-09-30T10:35:00.000Z',
}

const nextRecording = {
  ...recording,
  id: 2,
  title: 'ニュース７',
  startAt: '2026-10-01T10:00:00.000Z',
  startedAt: '2026-10-01T10:00:00.000Z',
  endedAt: '2026-10-01T10:30:00.000Z',
  createdAt: '2026-10-01T10:35:00.000Z',
}

// 40 本のシリーズ。id 101〜140 が 1 週ずつ新しくなる（id が大きいほど新しい）。
const longSeriesName = 'ロングシリーズ'
const longFirstId = 101
const longCount = 40
const longRecordings = Array.from({ length: longCount }, (_, index) => {
  const id = longFirstId + index
  const startAt = new Date(Date.UTC(2026, 0, 1 + index * 7, 12)).toISOString()
  return {
    ...recording,
    id,
    title: `ロングシリーズ 第${index + 1}話`,
    series: longSeriesName,
    startAt,
    startedAt: startAt,
    endedAt: new Date(Date.parse(startAt) + 1_800_000).toISOString(),
    media: recordingMedia(id, ['h264-720p', 'h264-cut']),
  }
})

// 15 本のシリーズ（id 201〜215）。行数が 40 本と違っても、ページの縦の長さが同じになることの比較に使う。
const midSeriesName = 'ミドルシリーズ'
const midFirstId = 201
const midCount = 15
const midRecordings = Array.from({ length: midCount }, (_, index) => {
  const id = midFirstId + index
  const startAt = new Date(Date.UTC(2026, 0, 1 + index * 7, 12)).toISOString()
  return {
    ...longRecordings[0],
    id,
    title: `ミドルシリーズ 第${index + 1}話`,
    series: midSeriesName,
    startAt,
    startedAt: startAt,
    endedAt: new Date(Date.parse(startAt) + 1_800_000).toISOString(),
    media: recordingMedia(id, ['h264-720p', 'h264-cut']),
  }
})
const seriesGroups = [
  { name: longSeriesName, rows: longRecordings },
  { name: midSeriesName, rows: midRecordings },
]

const trashRecording = {
  ...recording,
  id: 3,
  title: '録画した番組',
  deletedAt: '2026-10-02T10:40:00.000Z',
}

const inProgressRecording = {
  ...recording,
  id: 4,
  title: '録画中の番組',
  series: undefined,
  status: 'recording',
  startedAt: '2026-10-02T10:00:00.000Z',
  endedAt: undefined,
  sizeBytes: undefined,
  encodedAssets: [],
  encodeProfiles: [],
  ingest: { state: 'pending' },
}

const noSeriesRecording = {
  ...recording,
  id: 5,
  title: 'シリーズに属さない録画',
  series: null,
}

// 原本を消してカット版だけが残り、ドロップがある録画。
const cutOnlyRecording = {
  ...noSeriesRecording,
  id: 6,
  title: 'カット版だけが残った録画',
  media: recordingMedia(6, ['h264-cut'], { original: false }),
  sizeBytes: undefined,
  encodedAssets: [{ profile: 'h264-cut', cut: true, sizeBytes: 450_000_000, keepRanges: [{ startMs: 60_000, endMs: 9_000_000 }] }],
  encodeProfiles: ['h264-cut'],
  dropSummary: { packets: 1_800_000, drops: 714, errors: 0, scrambled: 0 },
}

const cutOnlyDropStats = [
  {
    pid: 256,
    pidType: 'video',
    packets: 1_500_000,
    drops: 500,
    errors: 0,
    scrambled: 0,
    // 切られた行、残る行、2 時間台で byte offset が 10 GB 台の行、時刻不明の行、「N 件中 M 件を表示」の行。
    positions: [
      { byteOffset: 123_456, elapsedMs: 30_000 },
      { byteOffset: 9_123_456, elapsedMs: 90_000 },
      { byteOffset: 10_737_418_240, elapsedMs: 7_800_000 },
      { byteOffset: 10_737_500_000 },
    ],
  },
  // 「位置は未採取」の行。
  { pid: 272, pidType: 'audio', packets: 200_000, drops: 214, errors: 0, scrambled: 0, positions: [] },
  // ドロップが無い PID。
  { pid: 0, pidType: 'pat', packets: 100_000, drops: 0, errors: 0, scrambled: 0, positions: [] },
]

// 右にシリーズの棚が並ぶと、広い画面でも表の枠が狭くなる。
const cutOnlySeriesRecording = {
  ...cutOnlyRecording,
  id: 7,
  series: 'ニュース７',
  media: recordingMedia(7, ['h264-cut'], { original: false }),
}

const chapters = {
  source: 'auto',
  version: 'auto:detected:1',
  detectionPending: false,
  spans: [
    { startMs: 300_000, endMs: 330_000, label: 'CM', cut: true },
    { startMs: 900_000, endMs: 930_000, label: 'CM', cut: true },
  ],
}

const rule = {
  id: 5,
  name: 'ニュース７（平日）',
  enabled: true,
  priority: 0,
  keepOriginal: 'always',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

let purgeCalls = 0
// 棚の取得（`seriesOf` で `from` なし）の記録。シナリオごとに空にする。
let shelfRequests = []
// 値を入れると、棚の取得のうち、その `beforeId` をカーソルにした要求を 500 にする（自動読み込みの失敗を作る）。
let failShelfBeforeId = null
// 値を入れると、棚の取得のうち、その `beforeId` をカーソルにした最初の要求に応答しない（取得中のまま保つ）。
let holdShelfBeforeId = null

/** keysetPage は `GET /api/recordings` の並び順・キーセットカーソル・件数上限を行に当てる。 */
function keysetPage(rows, params) {
  const desc = params.get('order') !== 'asc'
  const sorted = [...rows].sort((a, b) => (desc ? -1 : 1) * (Date.parse(a.startAt) - Date.parse(b.startAt) || a.id - b.id))
  const before = params.get('before')
  const beforeId = params.get('beforeId')
  const rest = before === null || beforeId === null
    ? sorted
    : sorted.filter((item) => {
        const comparison = Date.parse(item.startAt) - Date.parse(before) || item.id - Number(beforeId)
        return desc ? comparison < 0 : comparison > 0
      })
  return rest.slice(0, Number(params.get('limit') ?? 50))
}

async function apiHandler({ path: apiPath, url, json, route }) {
  const method = route.request().method()
  if (apiPath === '/api/recordings/3/purge' && method === 'POST') {
    purgeCalls += 1
    return route.fulfill({ status: 204 })
  }
  if (apiPath === '/api/sites') return json(['default'])
  if (apiPath === '/api/capabilities') return json({ live: false, cmDetect: true })
  if (apiPath === '/api/breakers') return json([])
  if (apiPath === '/api/encode-profiles') return json([])
  if (apiPath === '/api/rules') return json([rule])
  if (apiPath === '/api/events') return sseKeepAlive(route)
  if (/^\/api\/sites\/[^/]+\/services$/.test(apiPath)) return json([])
  if (apiPath === '/api/recordings' && method === 'GET') {
    const seriesOf = Number(url.searchParams.get('seriesOf'))
    const group = seriesGroups.find(({ rows }) => rows.some((item) => item.id === seriesOf))
    if (group) {
      // 「次のエピソード」の窓（`from` つき）は昇順で起点以降、棚（`from` なし）はキーセットで返す。
      if (url.searchParams.has('from')) {
        return json(keysetPage(group.rows.filter((item) => item.id >= seriesOf), url.searchParams))
      }
      shelfRequests.push({
        order: url.searchParams.get('order'),
        limit: url.searchParams.get('limit'),
        before: url.searchParams.get('before'),
        beforeId: url.searchParams.get('beforeId'),
      })
      if (failShelfBeforeId !== null && url.searchParams.get('beforeId') === failShelfBeforeId) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' })
      }
      if (holdShelfBeforeId !== null && url.searchParams.get('beforeId') === holdShelfBeforeId) {
        holdShelfBeforeId = null
        return
      }
      return json(keysetPage(group.rows, url.searchParams))
    }
    return json(url.searchParams.has('seriesOf') ? [recording, nextRecording] : [recording])
  }
  if (apiPath === '/api/recording-shelves' && method === 'GET') {
    return json(seriesGroups.map(({ name, rows }) => ({
      value: name,
      title: name,
      count: rows.length,
      playableCount: rows.length,
      unwatchedCount: rows.length,
      latestStartAt: rows.at(-1).startAt,
      representativeId: rows.at(-1).id,
      thumbnailUrl: `/api/media/recordings/${rows.at(-1).id}/thumbnail`,
      thumbnailSmallUrl: `/api/media/recordings/${rows.at(-1).id}/thumbnail?size=small`,
      thumbnailXsmallUrl: `/api/media/recordings/${rows.at(-1).id}/thumbnail?size=xsmall`,
    })))
  }
  const recordingMatch = /^\/api\/recordings\/(\d+)$/.exec(apiPath)
  if (recordingMatch && method === 'GET') {
    const item = [recording, nextRecording, trashRecording, inProgressRecording, noSeriesRecording, cutOnlyRecording, cutOnlySeriesRecording, ...longRecordings, ...midRecordings]
      .find((candidate) => candidate.id === Number(recordingMatch[1]))
    return item ? json(item) : json({ error: 'not found' }, 404)
  }
  const chaptersMatch = /^\/api\/recordings\/(\d+)\/chapters$/.exec(apiPath)
  if (chaptersMatch && method === 'GET') return json(chapters)
  if (/^\/api\/recordings\/\d+\/drop-stats$/.test(apiPath) && method === 'GET') {
    return json(/^\/api\/recordings\/[67]\/drop-stats$/.test(apiPath) ? cutOnlyDropStats : [])
  }
  if (/^\/api\/media\/recordings\/\d+\/thumbnail$/.test(apiPath)) {
    return route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#263650"/><path d="M0 70 60 25l36 32 22-20 42 34v19H0Z" fill="#485d7c"/></svg>',
    })
  }
  if (/^\/api\/media\/recordings\/\d+\/seek-tiles$/.test(apiPath)) return route.fulfill({ status: 404 })
  if (/^\/api\/media\/recordings\/\d+\/file$/.test(apiPath)) {
    return route.fulfill({ status: 404 })
  }
  return json([])
}

function measureLayout() {
  const rect = (selector) => {
    const element = document.querySelector(selector)
    if (!element) return null
    const { x, y, width, height, bottom } = element.getBoundingClientRect()
    return { x, y, width, height, bottom }
  }
  const detail = rect('[data-testid="recording-detail-body"]')
  const player = rect('[data-testid="recording-player-frame"]')
  const playbackGroup = rect('[data-testid="recording-playback-group"]')
  const playerColumn = rect('[data-testid="recording-player-column"]')
  const title = rect('[data-testid="recording-title-row"] h2')
  const description = rect('[data-testid="recording-description"]')
  const shelf = rect('[data-testid="recording-series-shelf"]')
  const viewport = { width: innerWidth, height: innerHeight }
  const groups = Object.fromEntries(
    [
      'recording-playback-group',
      'recording-continuation-group',
      'recording-program-group',
      'recording-assets-group',
      'recording-observations',
      'recording-actions-group',
    ].map((name) => {
      const element = document.querySelector(`[data-testid="${name}"]`)
      return [name, element ? Math.round((element.getBoundingClientRect().height / viewport.height) * 1000) / 10 : null]
    }),
  )
  const tabs = rect('[data-testid="recording-detail-tabs"]')
  const tabPanelCount = document.querySelectorAll('[data-testid="recording-detail-tab-panel"]').length
  const outsideProgramTrackCount = document.querySelectorAll('[data-testid="recorded-outside-program-range"]').length
  const outsideProgramSegmentCount = document.querySelectorAll(
    '[data-testid="recorded-after-program"]',
  ).length
  return {
    viewport,
    detail,
    player,
    playerColumn,
    title,
    description,
    shelf,
    playerHeightRatio: player ? Math.round((player.height / viewport.height) * 1000) / 1000 : null,
    playerVisibleInFirstViewport: player !== null && player.y >= 0 && player.bottom <= viewport.height,
    playbackToTitleGapPx: playbackGroup && playerColumn
      ? Math.round((playerColumn.y - playbackGroup.bottom) * 100) / 100
      : null,
    titleVisibleInFirstViewport: title !== null && title.y >= 0 && title.bottom <= viewport.height,
    descriptionVisibleInFirstViewport: description !== null && description.bottom <= viewport.height,
    shelfTopAlignedWithTitle: shelf !== null && title !== null && Math.abs(shelf.y - title.y) <= 1,
    shelfRightOfTitleColumn: shelf !== null && playerColumn !== null && shelf.x >= playerColumn.x + playerColumn.width,
    shelfRightEdgeWithinPlayer: shelf !== null && player !== null && shelf.x + shelf.width <= player.x + player.width + 1,
    shelfTopVisibleInFirstViewport: shelf !== null && shelf.y >= 0 && shelf.y < viewport.height,
    tabs,
    tabPanelCount,
    outsideProgramTrackCount,
    outsideProgramSegmentCount,
    groups,
  }
}

log(`URL: ${URL_BASE}`)
log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit([
  ['recording', ListRecordingsResponseItem, recording],
  ['trashRecording', ListRecordingsResponseItem, trashRecording],
  ['inProgressRecording', ListRecordingsResponseItem, inProgressRecording],
  ['noSeriesRecording', ListRecordingsResponseItem, noSeriesRecording],
  ['cutOnlyRecording', ListRecordingsResponseItem, cutOnlyRecording],
  ['cutOnlySeriesRecording', ListRecordingsResponseItem, cutOnlySeriesRecording],
  ['cutOnlyDropStats[0]', ListRecordingDropStatsResponseItem, cutOnlyDropStats[0]],
  ['cutOnlyDropStats[1]', ListRecordingDropStatsResponseItem, cutOnlyDropStats[1]],
  ['longRecordings[0]', ListRecordingsResponseItem, longRecordings[0]],
  ['midRecordings[0]', ListRecordingsResponseItem, midRecordings[0]],
], ng)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)

const browser = await launchBrowser()
let seriesGapPx
for (const viewport of [
  { name: 'desktop-1280x720', desktop: true, width: 1280, height: 720 },
  { name: 'desktop-1280x800', desktop: true, width: 1280, height: 800 },
  { name: 'desktop-1920x1080', desktop: true, width: 1920, height: 1080 },
  { name: 'mobile-400x800', desktop: false, width: 400, height: 800 },
]) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
  })
  await context.clock.setFixedTime(new Date('2026-09-30T11:00:00.000Z'))
  const page = await context.newPage()
  await installApiStubs(page, apiHandler)
  await page.goto(`${URL_BASE}/recordings/1`, { waitUntil: 'domcontentloaded' })
  await page.getByText('ニュース７', { exact: true }).first().waitFor({ timeout: 15000 })
  await page.locator('[data-testid="recording-player-frame"]').waitFor({ timeout: 15000 })

  const measured = await page.evaluate(measureLayout)
  log(`\n=== ${viewport.name} ${viewport.width}×${viewport.height}: 面積実測 ===`)
  log(JSON.stringify(measured, null, 2))
  if (viewport.name === 'desktop-1280x800') {
    seriesGapPx = measured.playbackToTitleGapPx
    if (seriesGapPx !== 32) {
      ng.push(`series: 映像とタイトル行の間隔が ${seriesGapPx ?? '未測定'}px（期待 32px）`)
    }
  }
  if (!measured.playerVisibleInFirstViewport) {
    ng.push(`${viewport.name}: 映像全体が最初の画面に収まらない`)
  }
  if (viewport.desktop && !measured.descriptionVisibleInFirstViewport) {
    ng.push(`${viewport.name}: タイトルと説明の先頭2行が最初の画面に収まらない`)
  }
  if (viewport.desktop && !measured.titleVisibleInFirstViewport) {
    ng.push(`${viewport.name}: タイトルが最初の画面に収まらない`)
  }
  if (viewport.desktop && !measured.shelfTopAlignedWithTitle) {
    ng.push(`${viewport.name}: シリーズ棚の上端がタイトル行の上端と揃わない`)
  }
  if (viewport.desktop && !measured.shelfRightOfTitleColumn) {
    ng.push(`${viewport.name}: シリーズ棚がタイトル列の右にない`)
  }
  if (viewport.desktop && !measured.shelfRightEdgeWithinPlayer) {
    ng.push(`${viewport.name}: シリーズ棚の右端が映像の右端を超える（下段が映像の上限幅を超えて広がっている）`)
  }
  if (viewport.desktop && !measured.shelfTopVisibleInFirstViewport) {
    ng.push(`${viewport.name}: シリーズ棚の上端が最初の画面に入らない`)
  }
  if (measured.outsideProgramTrackCount !== 1 || measured.outsideProgramSegmentCount !== 1) {
    ng.push(`${viewport.name}: チューナー待機時間を除いた番組枠外の終了区間が一本のシークバーに点線表示されない`)
  }

  const tabList = page.locator('[data-testid="recording-detail-tabs"]')
  if ((await tabList.count()) !== 1) {
    ng.push(`${viewport.name}: 番組・版・記録のタブ見出しが1つ表示されない`)
  } else {
    // 層 3・4 は選んだタブの中身だけが DOM にある（閉じた状態で面積を使わない）。パネル数だけでは
    // 常に 1 になって何も言えないので、タブごとにどの塊が DOM にあるかを見る。
    const groupOf = { 番組: 'recording-program-group', 版: 'recording-assets-group', 記録: 'recording-observations' }
    if ((await page.getByRole('menuitem').count()) !== 0) ng.push(`${viewport.name}: 閉じた ⋮ メニューの中身が DOM にある`)
    for (const [tabName, testId] of Object.entries(groupOf)) {
      await page.getByRole('tab', { name: tabName }).click()
      const present = await page.evaluate(
        (ids) => ids.filter((id) => document.querySelector(`[data-testid="${id}"]`) !== null),
        Object.values(groupOf),
      )
      if (present.length !== 1 || present[0] !== testId) {
        ng.push(`${viewport.name}: 「${tabName}」を選んだときに DOM にある塊が ${JSON.stringify(present)}（期待 [${testId}] だけ）`)
      }
    }
    // 初期選択の確認（下）のため、最初のタブへ戻す。
    await page.getByRole('tab', { name: viewport.desktop ? '版' : '番組' }).click()
  }
  const expectedSelectedTab = viewport.desktop ? '版' : '番組'
  if (!(await page.getByRole('tab', { name: expectedSelectedTab }).getAttribute('aria-selected') === 'true')) {
    ng.push(`${viewport.name}: 初期選択タブが「${expectedSelectedTab}」ではない`)
  }
  const shelfVisible = await page.locator('[data-testid="recording-series-shelf"]').isVisible().catch(() => false)
  if (shelfVisible !== viewport.desktop) {
    ng.push(`${viewport.name}: シリーズ棚の表示条件が一致しない`)
  }

  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${viewport.name}.png`), fullPage: true, animations: 'disabled' })
  }

  const more = page.getByRole('button', { name: '録画のその他の操作' })
  if ((await more.count()) !== 1) {
    ng.push(`${viewport.name}: ページ見出しのその他メニューが表示されない`)
  } else {
    await more.click()
    try {
      await page.getByRole('menu').waitFor({ state: 'visible', timeout: 2000 })
    } catch {
      ng.push(`${viewport.name}: その他メニューを開けない`)
    }
    if (await page.getByText('今すぐ完全削除', { exact: true }).count() !== 0) {
      ng.push(`${viewport.name}: 通常の録画に今すぐ完全削除が表示される`)
    }
    // 行の高さはラフ（13px × 行間 1.7 + 上下 7px = 36px）を下限にする。詰まると押し分けにくく窮屈に見える。
    const rows = await page.getByRole('menuitem').evaluateAll((items) =>
      // 開くアニメーション（zoom-in-95）の途中で測らないよう、変形の影響を受けない offsetHeight を使う。
      items.map((item) => ({ text: item.textContent.trim(), height: item.offsetHeight })),
    )
    log(`  ${viewport.name} ⋮ メニューの行: ${JSON.stringify(rows)}`)
    for (const row of rows) {
      if (row.height < 36) ng.push(`${viewport.name}: ⋮ メニューの「${row.text}」の行の高さが ${row.height}px（ラフは 36px）`)
    }
    await page.keyboard.press('Escape')
  }
  if (EVIDENCE_DIR && !viewport.desktop) {
    await page.locator('[data-testid="recording-player-frame"]').hover()
    await page.getByRole('button', { name: '再生設定' }).click()
    await page.getByTestId('playback-settings').waitFor({ timeout: 5000 })
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'mobile-playback-settings-400x800.png'), fullPage: true, animations: 'disabled' })
  }
  await context.close()
}

const trashContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
const trashPage = await trashContext.newPage()
await installApiStubs(trashPage, apiHandler)
await trashPage.goto(`${URL_BASE}/recordings/3`, { waitUntil: 'domcontentloaded' })
await trashPage.getByRole('button', { name: '復元' }).waitFor({ timeout: 15000 })
if (await trashPage.getByRole('tab').count() !== 1) ng.push('trash: 番組タブだけが表示されない')
if (await trashPage.locator('[data-testid="recording-series-shelf"]').count() !== 0) {
  ng.push('trash: シリーズ棚が表示される')
}
if (await trashPage.locator('video, img, a[download], a[href*="/file"]').count() !== 0) {
  ng.push('trash: 再生・サムネイル・ダウンロードが表示される')
}
await trashPage.getByRole('button', { name: '録画のその他の操作' }).click()
await trashPage.getByRole('menuitem', { name: '今すぐ完全削除' }).click()
await trashPage.getByRole('alertdialog').waitFor({ timeout: 5000 })
if (purgeCalls !== 0) ng.push('trash: 確認前に purge API を呼び出す')
if (EVIDENCE_DIR) {
  await trashPage.screenshot({ path: path.join(EVIDENCE_DIR, 'trash.png'), fullPage: true, animations: 'disabled' })
}
await trashPage.getByRole('button', { name: 'キャンセル' }).click()
if (purgeCalls !== 0) ng.push('trash: 完全削除のキャンセルで purge API を呼び出す')
await trashPage.getByRole('button', { name: '録画のその他の操作' }).click()
await trashPage.getByRole('menuitem', { name: '今すぐ完全削除' }).click()
await trashPage.getByRole('button', { name: '完全削除を予約する' }).click()
if (purgeCalls !== 1) ng.push('trash: 確認後に purge API を呼び出さない')
await trashContext.close()

const recordingContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
const recordingPage = await recordingContext.newPage()
await installApiStubs(recordingPage, apiHandler)
await recordingPage.goto(`${URL_BASE}/recordings/4`, { waitUntil: 'domcontentloaded' })
await recordingPage.getByRole('heading', { name: '録画中の番組' }).waitFor({ timeout: 15000 })
await recordingPage.getByTestId('recording-assets-group').waitFor({ timeout: 5000 })
if (await recordingPage.locator('video').count() !== 0) ng.push('recording: encoded player がないのに video が表示される')
if (await recordingPage.getByRole('tab').count() < 2) ng.push('recording: 版タブの中身があるのにタブがない')
if (await recordingPage.getByTestId('recording-original-row').count() !== 1) {
  ng.push('recording: 取り込み中の原本 TS 行が1つだけ表示されない')
}
if (await recordingPage.getByTestId('recording-version-row').count() !== 0) {
  ng.push('recording: 取り込み中に未完成の変換版が表示される')
}
if (await recordingPage.locator('[data-testid="recording-original-row"] a').count() !== 0) {
  ng.push('recording: 取り込み中の原本 TS に未完成のダウンロードリンクが出る')
}
if (EVIDENCE_DIR) {
  await recordingPage.screenshot({ path: path.join(EVIDENCE_DIR, 'recording.png'), fullPage: true, animations: 'disabled' })
}
await recordingContext.close()

const noSeriesContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
const noSeriesPage = await noSeriesContext.newPage()
await installApiStubs(noSeriesPage, apiHandler)
await noSeriesPage.goto(`${URL_BASE}/recordings/5`, { waitUntil: 'domcontentloaded' })
await noSeriesPage.getByRole('heading', { name: 'シリーズに属さない録画' }).waitFor({ timeout: 15000 })
await noSeriesPage.locator('[data-testid="recording-player-frame"]').waitFor({ timeout: 15000 })
const noSeriesLayout = await noSeriesPage.evaluate(measureLayout)
log('\n=== no-series 1280×800: 映像と下段の位置 ===')
log(JSON.stringify(noSeriesLayout, null, 2))
if (noSeriesLayout.player === null || noSeriesLayout.playerColumn === null) {
  ng.push('no-series: 映像または下段カラムを測定できない')
} else if (
  Math.abs(noSeriesLayout.player.x - noSeriesLayout.playerColumn.x) > 1 ||
  Math.abs(noSeriesLayout.player.width - noSeriesLayout.playerColumn.width) > 1
) {
  ng.push('no-series: 映像と下段カラムの左右位置または幅が揃わない')
}
if (noSeriesLayout.playbackToTitleGapPx !== 32 || noSeriesLayout.playbackToTitleGapPx !== seriesGapPx) {
  ng.push(`no-series: 映像とタイトル行の間隔が ${noSeriesLayout.playbackToTitleGapPx ?? '未測定'}px（シリーズあり ${seriesGapPx ?? '未測定'}px、期待 32px）`)
}
if (await noSeriesPage.locator('[data-testid="recording-series-shelf"]').count() !== 0) {
  ng.push('no-series: シリーズ棚が表示される')
}
if (EVIDENCE_DIR) {
  await noSeriesPage.screenshot({ path: path.join(EVIDENCE_DIR, 'no-series-1280x800.png'), fullPage: true, animations: 'disabled' })
}
await noSeriesContext.close()


// ===== シリーズ棚（40 本のシリーズ。issue #2529）=====
const shelfEngine = process.env.E2E_BROWSER ?? 'chromium'
const shelfBrowser = shelfEngine === 'chromium' ? browser : await launchBrowser(shelfEngine)
log(`\n=== シリーズ棚（${shelfEngine}）===`)

async function openShelfPage(id, viewport, { waitForSummary = true } = {}) {
  const context = await shelfBrowser.newContext({ viewport, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  await context.clock.setFixedTime(new Date('2026-12-09T03:00:00.000Z'))
  const page = await context.newPage()
  await installApiStubs(page, apiHandler)
  const emit = await installServerEvents(page)
  shelfRequests = []
  await page.goto(`${URL_BASE}/recordings/${id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-testid="recording-series-shelf"]').waitFor({ timeout: 15000 })
  if (waitForSummary) await page.locator('[data-testid="series-shelf-summary"]').waitFor({ timeout: 15000 })
  // 位置の決定（useLayoutEffect）と番兵の観測を済ませる。
  await page.waitForTimeout(500)
  return { context, page, emit }
}

const shelfIds = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="series-shelf-scroll"] li a')].map((a) => Number(a.getAttribute('href').split('/').pop())),
  )

async function waitUntil(condition, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

const range = (from, to) => Array.from({ length: Math.abs(to - from) + 1 }, (_, index) => (from <= to ? from + index : from - index))
const sameList = (left, right) => left.length === right.length && left.every((value, index) => value === right[index])

function measureShelf() {
  const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
  const shelf = document.querySelector('[data-testid="series-shelf-panel"]')
  const header = document.querySelector('header')
  const current = scroll?.querySelector('[aria-current="page"]')
  const rect = (element) => (element ? element.getBoundingClientRect() : null)
  const scrollRect = rect(scroll)
  const currentRect = rect(current)
  return {
    viewportHeight: innerHeight,
    pageHeight: document.documentElement.scrollHeight,
    headerHeight: header ? header.getBoundingClientRect().height : 0,
    shelfHeight: shelf ? shelf.getBoundingClientRect().height : null,
    shelfTopInPage: shelf ? shelf.getBoundingClientRect().top + scrollY : null,
    scrollClientHeight: scroll?.clientHeight ?? null,
    scrollContentHeight: scroll?.scrollHeight ?? null,
    scrollTop: scroll?.scrollTop ?? null,
    currentInView:
      scrollRect !== null && currentRect !== null &&
      currentRect.top >= scrollRect.top - 1 && currentRect.bottom <= scrollRect.bottom + 1,
    currentIsFirstRow: current !== null && current.closest('ul')?.querySelector('li a') === current,
  }
}

// ① 40 本のシリーズの棚のパネルは、画面の高さ − ヘッダー − 余白（2rem）の予算に沿い、タブを切り替えても変わらない。
//    ページの縦の長さは「棚の上端 + 予算」で止まり、行数（40 本と 15 本）で変わらない。
for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }, { width: 2560, height: 1440 }]) {
  const name = `${viewport.width}x${viewport.height}`
  const mid = await openShelfPage(midFirstId + midCount - 1, viewport)
  const midMeasured = await mid.page.evaluate(measureShelf)
  await mid.context.close()
  const long = await openShelfPage(longFirstId + longCount - 1, viewport)
  const longMeasured = await long.page.evaluate(measureShelf)
  const budget = viewport.height - longMeasured.headerHeight - 32
  log(`  ${name} 15 本: ${JSON.stringify(midMeasured)}`)
  log(`  ${name} 40 本（予算 ${budget}px）: ${JSON.stringify(longMeasured)}`)
  if (!(longMeasured.scrollContentHeight > longMeasured.scrollClientHeight + 100)) {
    ng.push(`shelf ${name}: 40 本の行がスクロール領域に収まらずあふれていない（content ${longMeasured.scrollContentHeight} / client ${longMeasured.scrollClientHeight}）`)
  }
  // (a) パネルの高さが予算に沿う（予算以下で、予算から 48px 以内）。
  if (!(longMeasured.shelfHeight <= budget + 1 && longMeasured.shelfHeight >= budget - 48)) {
    ng.push(`shelf ${name}: 40 本のパネルの高さ ${longMeasured.shelfHeight}px が予算 ${budget}px（画面 − ヘッダー − 2rem）に沿わない`)
  }
  // (b) タブを切り替えても、スクロール領域の高さが変わらない。
  const clientHeights = {}
  for (const tabName of ['番組', '版', '記録']) {
    await long.page.getByRole('tab', { name: tabName }).click()
    await long.page.waitForTimeout(150)
    clientHeights[tabName] = await long.page.evaluate(() => document.querySelector('[data-testid="series-shelf-scroll"]').clientHeight)
  }
  if (new Set(Object.values(clientHeights)).size !== 1) {
    ng.push(`shelf ${name}: タブの切り替えでスクロール領域の高さが変わる ${JSON.stringify(clientHeights)}`)
  }
  // (c) ページの縦の長さは「棚の上端 + 予算」と下の余白（64px）以下で、15 本と 40 本で同じ。
  const longTop = await long.page.evaluate(() => document.querySelector('[data-testid="series-shelf-panel"]').getBoundingClientRect().top + scrollY)
  const longPageHeight = await long.page.evaluate(() => document.documentElement.scrollHeight)
  if (!(longPageHeight <= longTop + budget + 64)) {
    ng.push(`shelf ${name}: 40 本のページの縦の長さ ${longPageHeight}px が「棚の上端 ${Math.round(longTop)}px + 予算 ${budget}px + 余白 64px」を超える`)
  }
  // 15 本でも予算を超える（領域があふれる）画面でだけ比べる。予算に収まる画面では、15 本のパネルが短くなって当然。
  if (midMeasured.scrollContentHeight > midMeasured.scrollClientHeight + 1 && !(longMeasured.pageHeight <= midMeasured.pageHeight + 2 && midMeasured.pageHeight <= longMeasured.pageHeight + 2)) {
    ng.push(`shelf ${name}: ページの縦の長さが行数で変わる（15 本 ${midMeasured.pageHeight}px / 40 本 ${longMeasured.pageHeight}px）`)
  }
  if (EVIDENCE_DIR) {
    // 40 本のシリーズを、ページを下までスクロールして棚が見えている状態で撮る。
    await long.page.getByRole('tab', { name: '版' }).click()
    await long.page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight))
    await long.page.waitForTimeout(300)
    await long.page.screenshot({ path: path.join(EVIDENCE_DIR, `shelf-${name}.png`), animations: 'disabled' })
  }
  await long.context.close()
}

// ② 最新の回を開くと先頭から新しい順。下端までスクロールすると古い側の次のページを読み、ページは伸びない。
{
  const { context, page } = await openShelfPage(longFirstId + longCount - 1, { width: 1440, height: 900 })
  const latestId = longFirstId + longCount - 1
  const before = await page.evaluate(measureShelf)
  const ids = await shelfIds(page)
  if (!sameList(ids, range(latestId, latestId - 15))) ng.push(`shelf 最新: 初回の並びが ${JSON.stringify(ids)}（期待 ${latestId}〜${latestId - 15}）`)
  // 開いている回の枠（ring-1）は box-shadow で、スクロール領域の縁で切られる。先頭の行の上に 1px 以上の余白がある。
  const ringGap = await page.evaluate(() => {
    const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
    return scroll.querySelector('[aria-current="page"]').getBoundingClientRect().top - scroll.getBoundingClientRect().top
  })
  if (!(ringGap >= 1)) ng.push(`shelf 最新: 先頭の行の上の余白が ${ringGap}px で、開いている回の枠の上辺が切れる`)
  if (EVIDENCE_DIR) {
    await page.locator('[data-testid="series-shelf-scroll"]').screenshot({ path: path.join(EVIDENCE_DIR, 'shelf-first-row-ring.png'), animations: 'disabled' })
  }
  if (before.scrollTop !== 0 || !before.currentIsFirstRow) ng.push(`shelf 最新: 先頭から表示されない（scrollTop ${before.scrollTop}）`)
  const initial = shelfRequests.map((request) => `${request.order}:${request.limit}:${request.beforeId}`).sort()
  if (!sameList(initial, [`asc:15:${latestId}`, `desc:15:${latestId}`])) {
    ng.push(`shelf 最新: 初回の取得が ${JSON.stringify(initial)}（期待 asc/desc とも limit=15・beforeId=${latestId}）`)
  }
  const startAtOf = (id) => longRecordings.find((item) => item.id === id).startAt
  if (shelfRequests.some((request) => request.before !== startAtOf(latestId))) ng.push('shelf 最新: 初回の before が開いている回の startAt ではない')

  await page.evaluate(() => {
    const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
    scroll.scrollTop = scroll.scrollHeight
  })
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="series-shelf-scroll"] li').length === 31,
      undefined,
      { timeout: 8000 },
    )
  } catch {
    ng.push(`shelf 最新: 下端までスクロールしても古い側の次のページを読まない（${(await shelfIds(page)).length} 行）`)
  }
  const after = await page.evaluate(measureShelf)
  const idsAfter = await shelfIds(page)
  if (!sameList(idsAfter, range(latestId, latestId - 30))) ng.push(`shelf 最新: 続きを読んだ後の並びが ${idsAfter.length} 行で期待と違う`)
  const olderNext = shelfRequests.filter((request) => request.order === 'desc' && request.beforeId === String(latestId - 15))
  if (olderNext.length !== 1 || olderNext[0].before !== startAtOf(latestId - 15) || olderNext[0].limit !== '15') {
    ng.push(`shelf 最新: 古い側の続きがカーソル（最後の行 ${latestId - 15}）で 1 回だけ引かれない: ${JSON.stringify(shelfRequests)}`)
  }
  if (shelfRequests.filter((request) => request.order === 'asc').length !== 1) ng.push('shelf 最新: 新しい側（続き無し）を余分に引いている')
  if (after.pageHeight > before.pageHeight + 1) ng.push(`shelf 最新: 読み進めたらページが ${before.pageHeight}px から ${after.pageHeight}px に伸びた`)
  await context.close()
}

// ③ 古い回（20 話目）を開くと前後が並び、その回の行がスクロール領域の中に見える。
//    上端の近くまでスクロールすると新しい側の次のページを読み、上に足しても見ている行がずれない。
{
  const middleId = longFirstId + 19 // 第 20 話（id 120）。新しい側に 20 話分あり、1 ページ目（15 件）で続きがある。
  const { context, page } = await openShelfPage(middleId, { width: 1440, height: 900 })
  const startAtOf = (id) => longRecordings.find((item) => item.id === id).startAt
  const first = await page.evaluate(measureShelf)
  const ids = await shelfIds(page)
  if (!sameList(ids, range(middleId + 15, middleId - 15))) ng.push(`shelf 途中: 初回の並びが ${JSON.stringify(ids)}（期待 ${middleId + 15}〜${middleId - 15}）`)
  if (!first.currentInView) ng.push('shelf 途中: 開いている回の行がスクロール領域の中に見えない')
  if (!(first.scrollTop > 0)) ng.push(`shelf 途中: 開いたときに位置を決めていない（scrollTop ${first.scrollTop}）`)

  // 上端の近く（先頭の番兵から 3 行手前の範囲）まで戻す。先頭の行（最も新しい回）の位置を覚える。
  const topId = middleId + 15
  const rowTop = () =>
    page.evaluate((id) => {
      const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
      const row = scroll.querySelector(`a[href="/recordings/${id}"]`)
      return row === null ? null : row.getBoundingClientRect().top - scroll.getBoundingClientRect().top
    }, topId)
  // スクロールと「ずらす前の位置」の測定は同じ評価の中で行う。分けると、取得が終わった後（補正の有無で
  // 位置が変わった後）を「前」として測ってしまい、補正を外しても判定が落ちない。
  const rowTopBefore = await page.evaluate((id) => {
    const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
    scroll.scrollTop = 100
    const row = scroll.querySelector(`a[href="/recordings/${id}"]`)
    return row === null ? null : row.getBoundingClientRect().top - scroll.getBoundingClientRect().top
  }, topId)
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="series-shelf-scroll"] li').length === 36,
      undefined,
      { timeout: 8000 },
    )
  } catch {
    ng.push(`shelf 途中: 上端の近くまでスクロールしても新しい側の次のページを読まない（${(await shelfIds(page)).length} 行）`)
  }
  await page.waitForTimeout(300)
  const rowTopAfter = await rowTop()
  const afterIds = await shelfIds(page)
  log(`  途中: 先頭だった行の位置 ${rowTopBefore} → ${rowTopAfter}、行数 ${afterIds.length}`)
  // 新しい側は 20 話分（121〜140）。15 件読んだ後の残りは 5 話。
  if (!sameList(afterIds, range(middleId + 20, middleId - 15))) ng.push(`shelf 途中: 上に足した後の並びが ${afterIds.length} 行で期待と違う`)
  if (rowTopBefore === null || rowTopAfter === null || Math.abs(rowTopAfter - rowTopBefore) > 1.5) {
    ng.push(`shelf 途中: 上に足したら見ていた行がずれた（${rowTopBefore} → ${rowTopAfter}）`)
  }
  const newerNext = shelfRequests.filter((request) => request.order === 'asc' && request.beforeId === String(middleId + 15))
  if (newerNext.length !== 1 || newerNext[0].before !== startAtOf(middleId + 15) || newerNext[0].limit !== '15') {
    ng.push(`shelf 途中: 新しい側の続きがカーソル（最後の行 ${middleId + 15}）で 1 回だけ引かれない: ${JSON.stringify(shelfRequests)}`)
  }
  await context.close()
}

// ④ いちばん古い側の回を開いても、その回の行が見える。
{
  const { context, page } = await openShelfPage(longFirstId + 4, { width: 1440, height: 900 })
  const measured = await page.evaluate(measureShelf)
  if (!measured.currentInView) ng.push('shelf 古い: 古い回を開いたとき、その回の行がスクロール領域の中に見えない')
  await context.close()
}

// ⑤ 自動読み込みが失敗してボタンに落ちたとき、ボタンが隣の行に重ならない（上端と下端）。
{
  const middleId = longFirstId + 19
  failShelfBeforeId = String(middleId + 15) // 新しい側の 2 ページ目（カーソル 135）
  const { context, page } = await openShelfPage(middleId, { width: 1440, height: 900 })
  await page.evaluate(() => {
    document.querySelector('[data-testid="series-shelf-scroll"]').scrollTop = 100
  })
  try {
    await page.locator('[data-testid="series-shelf-newer-edge"] button').waitFor({ timeout: 20000 })
    const overlap = await page.evaluate(() => {
      const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
      const button = scroll.querySelector('[data-testid="series-shelf-newer-edge"] button').getBoundingClientRect()
      const row = scroll.querySelector('li a').getBoundingClientRect()
      return { buttonBottom: button.bottom, rowTop: row.top }
    })
    if (!(overlap.buttonBottom <= overlap.rowTop + 0.5)) {
      ng.push(`shelf ボタン: 上端のボタン（下端 ${overlap.buttonBottom}）が先頭の行（上端 ${overlap.rowTop}）に重なる`)
    }
  } catch {
    ng.push('shelf ボタン: 自動読み込みが失敗してもボタンが出ない')
  }
  failShelfBeforeId = null
  await context.close()
}
{
  const middleId = longFirstId + 19
  failShelfBeforeId = String(middleId - 15) // 古い側の 2 ページ目（カーソル 105）
  const { context, page } = await openShelfPage(middleId, { width: 1440, height: 900 })
  await page.evaluate(() => {
    const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
    scroll.scrollTop = scroll.scrollHeight
  })
  try {
    await page.locator('[data-testid="series-shelf-older-edge"] button').waitFor({ timeout: 20000 })
    const overlap = await page.evaluate(() => {
      const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
      const button = scroll.querySelector('[data-testid="series-shelf-older-edge"] button').getBoundingClientRect()
      const rows = scroll.querySelectorAll('li a')
      return { buttonTop: button.top, rowBottom: rows[rows.length - 1].getBoundingClientRect().bottom }
    })
    if (!(overlap.buttonTop >= overlap.rowBottom - 0.5)) {
      ng.push(`shelf ボタン: 下端のボタン（上端 ${overlap.buttonTop}）が末尾の行（下端 ${overlap.rowBottom}）に重なる`)
    }
  } catch {
    ng.push('shelf ボタン: 古い側の自動読み込みが失敗してもボタンが出ない')
  }
  failShelfBeforeId = null
  await context.close()
}

// ⑥ 続きの取得中に SSE の取り直しが割り込んでも、取り直した後に続きを読む。
{
  const latestId = longFirstId + longCount - 1
  const { context, page, emit } = await openShelfPage(latestId, { width: 1440, height: 900 })
  holdShelfBeforeId = String(latestId - 15)
  await page.evaluate(() => {
    const scroll = document.querySelector('[data-testid="series-shelf-scroll"]')
    scroll.scrollTop = scroll.scrollHeight
  })
  const held = await waitUntil(() => shelfRequests.some((request) => request.beforeId === String(latestId - 15)))
  if (!held) ng.push('shelf 取り直し: 下端で続きを要求しない')
  await emit('recordings')
  const resumed = await waitUntil(async () => (await shelfIds(page)).length === 31)
  if (!resumed) ng.push(`shelf 取り直し: 取り直しの後に続きを読まない（${(await shelfIds(page)).length} 行）`)
  holdShelfBeforeId = null
  await context.close()
}

if (shelfBrowser !== browser) await shelfBrowser.close()

// カット版の再生中のドロップ位置（issue #2727）。シリーズの有無と画面幅によらず、ページ本体も表も
// 横スクロールしない。位置の行は、360px では 2 行まで、それより広い画面では 1 行に収まる。
// `isMobile: true` は layout viewport が内容幅へ広がって横はみ出し判定が空虚に通るので使わない。
for (const item of [cutOnlyRecording, cutOnlySeriesRecording]) {
  for (const width of [360, 768, 1280, 1920]) {
    const label = `drop positions ${item.series ? 'series' : 'single'} ${width}px`
    const context = await browser.newContext({ viewport: { width, height: 800 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
    await context.clock.setFixedTime(new Date('2026-09-30T11:00:00.000Z'))
    const page = await context.newPage()
    await installApiStubs(page, apiHandler)
    await page.goto(`${URL_BASE}/recordings/${item.id}`, { waitUntil: 'domcontentloaded' })
    try {
      await page.getByRole('tab', { name: '記録' }).click({ timeout: 15000 })
      await page.getByTestId('drop-stats-details').locator('summary').click({ timeout: 15000 })
      await page.getByText('約 0:30').waitFor({ timeout: 8000 })
      await page.getByText('カット済み区間').waitFor({ timeout: 8000 })
      const measured = await page.evaluate(() => {
        const details = document.querySelector('[data-testid="drop-stats-details"]')
        const viewport = details.querySelector('.overflow-x-auto')
        // grid の項目は行の高さまで伸びるので、要素の高さではなく文字の行を数える。
        // 要素を含む Range は要素の箱の矩形も返し、文字の矩形と上端がずれるので、テキストノードごとに測る。
        const textRows = (node) => {
          const nodes = []
          if (node.nodeType === Node.TEXT_NODE) nodes.push(node)
          else {
            const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
            for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) nodes.push(text)
          }
          const tops = new Set()
          for (const text of nodes) {
            const range = document.createRange()
            range.selectNodeContents(text)
            for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top))
          }
          return tops.size
        }
        const lines = [...details.querySelectorAll('.flex-col')].flatMap((column) =>
          [...column.childNodes].map((node) => ({ text: node.textContent, rows: textRows(node) })),
        )
        return {
          viewportWidth: innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          tableClientWidth: viewport.clientWidth,
          tableScrollWidth: viewport.scrollWidth,
          lines,
        }
      })
      log(`\n=== ${label}: ${JSON.stringify(measured)} ===`)
      if (measured.documentWidth > measured.viewportWidth) {
        ng.push(`${label}: ページ本体が横スクロールする（${measured.documentWidth}px > ${measured.viewportWidth}px）`)
      }
      if (measured.tableScrollWidth > measured.tableClientWidth) {
        ng.push(`${label}: 表が横スクロールする（${measured.tableScrollWidth}px > ${measured.tableClientWidth}px）`)
      }
      // 映像の PID は位置 4 行と「N 件中 M 件を表示」、音声の PID は「位置は未採取」。
      const lines = measured.lines.filter((line) => line.text !== '—')
      const maxRows = width === 360 ? 2 : 1
      if (lines.length !== 6 || lines.some((line) => line.rows < 1 || line.rows > maxRows)) {
        ng.push(`${label}: 位置の行が ${maxRows} 行に収まらない ${JSON.stringify(measured.lines)}`)
      }
      if (EVIDENCE_DIR) {
        await page.getByTestId('drop-stats-details').screenshot({ path: path.join(EVIDENCE_DIR, `drop-positions-cut-${item.id}-${width}.png`), animations: 'disabled' })
      }
    } catch (error) {
      ng.push(`${label}: カット版の時刻が出ない（${error.message.split('\n')[0]}）`)
    }
    await context.close()
  }
}

await finish(ng, browser)
