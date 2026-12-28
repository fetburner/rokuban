// 録画の原本 TS の音声切替を、先読みがたまった状態で判定する。jsdom では測れないものだけをここで見る
// （e2e/README.md）。設定メニューの選択肢を押してから、WebAudio で聞こえる音が替わるまでを測る。
//
// フィクスチャは、どれも主が 440 Hz、副が 880 Hz、左右同じ音。
//   音声 2 本     1 本目が主、2 本目が副
//   二重音声 1 本 1 本の音声の中に主と副（channel_configuration 0、SCE 2 つ）
//   周波数の違う 2 本 主と副のサンプリング周波数が違う。副は途中で 440 Hz に変わる
//
// 判定（①〜③ は両方のフィクスチャ、④ と ⑤ は音声 2 本だけ）:
//   ① 副 → 標準 → 主 → 副 と選び、毎回 1 秒以内に選んだ音だけになる。先読みを聴き終えても前の音へ戻らず、
//      音も映像も途切れない
//   ② 切替の間に TS の要求が増えない（読み直さない）
//   ③ 続けて選ぶと、最後に選んだ音になる
//   ④ 一時停止中に選ぶと、再開から 1 秒以内に選んだ音だけになる
//   ⑤ バッファの外へシークした直後に選ぶと、シーク先で選んだ音になる
// 周波数の違う 2 本（48 kHz と 32 kHz の両方向）だけの判定:
//   ⑥ 副へ替えた後も、高さが変わる音が、放送でのその時刻に聞こえる。バッファに穴も空かない
//
// 使い方（サーバーも DB も要らない。API は page.route で差し替える）:
//   E2E_URL=http://localhost:4173 node e2e/run.mjs recording-audio
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  chooseAudio,
  ensureDualMonoTs,
  ensureTwoRateTs,
  ensureTwoStreamTs,
  mainToneFrom,
  openAudioMenu,
  position,
  readAhead,
  soundSince,
  startToneRecorder,
} from './audio-switch.mjs'
import {
  finish,
  fulfillRange,
  installApiStubs,
  launchBrowser,
  log,
  recordingMedia,
  recordingTsUrl,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const SETTINGS = '再生設定'
const RECORDING_ID = 1
const TS_URL = recordingTsUrl(RECORDING_ID)
const SECONDS = 120
// 選んでから聞こえるまでの上限。先読みは約 8 秒あるので、先読みを聴き終えてから替わる実装では届かない。
const LATENCY_LIMIT_MS = 1000
const DWELL_MS = 1500
const MIN_READ_AHEAD = 6
const ng = []
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const startedAt = new Date(Date.now() - 600_000).toISOString()
const recording = {
  id: RECORDING_ID,
  site: 'default',
  source: 'manual',
  serviceName: '音声切替テスト局',
  channelType: 'GR',
  channel: '99',
  networkId: 1,
  serviceId: 9202,
  eventId: 1,
  title: '音声切替の確認',
  startAt: startedAt,
  startedAt,
  endedAt: new Date(Date.now() - 480_000).toISOString(),
  createdAt: startedAt,
  durationMs: SECONDS * 1000,
  status: 'finished',
  keepOriginal: 'always',
  sizeBytes: 8_000_000,
  ingest: { state: 'committed' },
  cmDetection: { state: 'disabled' },
  media: recordingMedia(RECORDING_ID, [], { playbackUrl: TS_URL }),
  encodeProfiles: [],
  encodedAssets: [],
}
await validateFixturesOrExit([['recording', ListRecordingsResponseItem, recording]], ng)
await verifyBundleMatchesOrExit(URL_BASE, ng)

const fixtureDir = path.join(os.tmpdir(), 'rokuban-e2e-recording-audio')
const FIXTURES = [
  { name: '音声 2 本', ts: ensureTwoStreamTs(path.join(fixtureDir, `two-streams-${SECONDS}s.ts`), SECONDS), more: true },
  { name: '二重音声 1 本', ts: ensureDualMonoTs(path.join(fixtureDir, `dual-mono-${SECONDS}s.ts`), SECONDS), more: false },
]

// 副の高さが変わる時刻。選んだ時に変換済みの分（先読み）より後ろに置く。
const TONE_CHANGE_AT = 30
// 遅い側は、測る窓（43 ms）と、映像の最初のフレームと音声の始まりの差のぶんを見込む。
const TONE_CHANGE_TOLERANCE = 0.15
const RATE_FIXTURES = [[48_000, 32_000], [32_000, 48_000]].map(([mainRate, subRate]) => ({
  name: `${mainRate / 1000} kHz から ${subRate / 1000} kHz`,
  ts: ensureTwoRateTs(path.join(fixtureDir, `rate-${mainRate}-${subRate}-${TONE_CHANGE_AT}s.ts`), 45, { mainRate, subRate, changeAt: TONE_CHANGE_AT }),
}))

async function openRecording(browser, bytes) {
  const page = await browser.newPage()
  const requests = []
  await installApiStubs(page, async ({ path: p, json, route }) => {
    if (p === TS_URL) {
      requests.push(route.request().headers().range ?? '')
      return fulfillRange(route, bytes, 'video/MP2T')
    }
    if (p === '/api/sites') return json(['default'])
    if (p === '/api/capabilities') return json({ live: false, cmDetect: false })
    if (p === '/api/events') return sseKeepAlive(route)
    if (p === '/api/recordings') return json([recording])
    if (p === `/api/recordings/${RECORDING_ID}`) return json(recording)
    if (p === `/api/recordings/${RECORDING_ID}/chapters`) {
      return json({ source: 'auto', version: 'v1', detectionPending: false, spans: [] })
    }
    if (p.startsWith('/api/media/')) return route.fulfill({ status: 404 })
    if (route.request().method() !== 'GET') return route.fulfill({ status: 204 })
    return json([])
  })
  await page.goto(`${URL_BASE}/recordings/${RECORDING_ID}`, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: '再生', exact: true }).first().click({ timeout: 15_000 })
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video !== null && !video.paused && video.currentTime > 0
  }, undefined, { timeout: 30_000 })
  await startToneRecorder(page)
  return { page, requests }
}

/** waitForReadAhead は先読みがたまるまで待つ。たまらないと、遅い実装でもすぐ替わって判定にならない。 */
async function waitForReadAhead(page, what) {
  const deadline = Date.now() + 20_000
  let ahead = await readAhead(page)
  while (ahead < MIN_READ_AHEAD && Date.now() < deadline) {
    await sleep(200)
    ahead = await readAhead(page)
  }
  if (ahead < MIN_READ_AHEAD) ng.push(`${what}: 先読みが ${MIN_READ_AHEAD} 秒たまらない（${ahead.toFixed(1)} 秒）`)
  return ahead
}

/** judge は `since` からの音が、上限までに choice の音だけになり、その後も途切れず戻らないことを見る。 */
async function judge(page, what, choice, since, note = '') {
  const heard = await soundSince(page, choice, since)
  log(`  ${what}: 遅れ ${heard.latencyMs ?? '—'} ms、前の音 ${heard.strayMs} ms、無音 ${heard.quietMs} ms、` +
    `フレームの間隔の最大 ${heard.frameGapMs} ms${note}`)
  if (heard.latencyMs === null) return ng.push(`${what}: 選んだ音にならない`)
  if (heard.latencyMs > LATENCY_LIMIT_MS) ng.push(`${what}: 選んだ音になるまで ${heard.latencyMs} ms（上限 ${LATENCY_LIMIT_MS} ms）`)
  if (heard.strayMs > 0) ng.push(`${what}: 替わった後に前の音が ${heard.strayMs} ms 聞こえる`)
  if (heard.quietMs > 300) ng.push(`${what}: 替わった後に音が ${heard.quietMs} ms 途切れる`)
  if (heard.frameGapMs > 1000) ng.push(`${what}: 映像が ${heard.frameGapMs} ms 止まる`)
  return undefined
}

async function checkFixture(browser, { name, ts, more }) {
  const { page, requests } = await openRecording(browser, readFileSync(ts))
  // 二重音声のフィクスチャの先頭（約 1 秒）はモノラルで、副が無い。そこを過ぎてから始める。
  await page.waitForFunction(() => document.querySelector('video').currentTime > 2, undefined, { timeout: 15_000 })

  log(`\n=== ${name}: ① 先読みがある状態での切替 ===`)
  const requestsBefore = requests.length
  for (const [i, choice] of ['sub', 'standard', 'main', 'sub'].entries()) {
    const what = `${name} ① ${i + 1} 回目（${choice}）`
    const ahead = await waitForReadAhead(page, what)
    const from = await position(page)
    const chosenAt = await chooseAudio(page, SETTINGS, choice)
    // 前の音が先読みの後ろに残っていないかを見るため、最初の切替だけは先読みを聴き終えるまで聴く。
    const dwell = i === 0 ? (ahead + 1) * 1000 : DWELL_MS
    // 主と標準は同じ音なので、遅れは 0 に近い。音が替わらず、途切れもしないことを見る。
    await sleep(dwell)
    await judge(page, what, choice, chosenAt, `（先読み ${ahead.toFixed(1)} 秒）`)
    const moved = (await position(page)) - from
    if (moved < dwell / 1000 - 1) ng.push(`${what}: 再生が進まない（${moved.toFixed(2)} 秒）`)
  }

  log(`=== ${name}: ② TS の要求 ===`)
  log(`  切替の前 ${requestsBefore} 件、後 ${requests.length} 件`)
  if (requests.length !== requestsBefore) ng.push(`${name} ②: 切替で TS の要求が ${requests.length - requestsBefore} 件増えた`)

  log(`=== ${name}: ③ 続けて選ぶ ===`)
  let lastAt = 0
  for (const choice of ['main', 'sub', 'standard', 'sub', 'main']) lastAt = await chooseAudio(page, SETTINGS, choice)
  // 途中で選んだ音も、最後に選ぶより前に替わっていれば聞こえる。上限の時間が過ぎた後だけを見る。
  await sleep(LATENCY_LIMIT_MS + DWELL_MS)
  await judge(page, `${name} ③ 続けて 5 回（最後は主）の ${LATENCY_LIMIT_MS} ms 後から`, 'main', lastAt + LATENCY_LIMIT_MS)

  if (more) {
    log(`=== ${name}: ④ 一時停止中に選ぶ ===`)
    await waitForReadAhead(page, `${name} ④`)
    await page.evaluate(() => document.querySelector('video').pause())
    await chooseAudio(page, SETTINGS, 'sub')
    await sleep(500)
    if (!(await page.evaluate(() => document.querySelector('video').paused))) ng.push(`${name} ④: 選ぶと再生が始まる`)
    const resumedAt = await page.evaluate(async () => {
      const at = performance.now()
      window.__frames.length = 0
      await document.querySelector('video').play()
      return at
    })
    await sleep(DWELL_MS)
    await judge(page, `${name} ④ 一時停止中に副`, 'sub', resumedAt)

    log(`=== ${name}: ⑤ シークの直後に選ぶ ===`)
    await openAudioMenu(page, SETTINGS)
    const target = 80
    // シークの読み直しが終わる前に選ぶため、シークと選択を同じ task で行う。
    await page.getByRole('menuitemradio', { name: '主音声', exact: true }).evaluate((item, to) => {
      document.querySelector('video').currentTime = to
      item.click()
    }, target)
    await page.waitForFunction((to) => {
      const video = document.querySelector('video')
      return !video.seeking && video.currentTime > to + 0.3
    }, target, { timeout: 15_000 })
    const settledAt = await page.evaluate(() => performance.now())
    await sleep(DWELL_MS)
    await judge(page, `${name} ⑤ シークの直後に主`, 'main', settledAt)
    const at = await position(page)
    if (at < target + 1 || at > target + 10) ng.push(`${name} ⑤: 再生位置が ${at.toFixed(2)} 秒（シーク先は ${target} 秒）`)
  }
  await page.close()
}

/** waitForBuffered は `to` 秒までバッファに入るまで待ち、入った範囲をすべて返す。 */
async function waitForBuffered(page, to) {
  await page.waitForFunction((end) => {
    const { buffered } = document.querySelector('video')
    return buffered.length > 0 && buffered.end(buffered.length - 1) > end
  }, to, { timeout: 20_000 })
  return page.evaluate(() => {
    const { buffered } = document.querySelector('video')
    return [...Array(buffered.length).keys()].map((i) => [buffered.start(i), buffered.end(i)])
  })
}

async function checkRates(browser, { name, ts }) {
  log(`\n=== ${name}: ⑥ サンプリング周波数の違う音声へ替えた後の、映像とのずれ ===`)
  const { page } = await openRecording(browser, readFileSync(ts))
  await chooseAudio(page, SETTINGS, 'sub')
  // バッファの外へのシークは TS を読み直すので、ずれが消えてしまう。バッファの中だけを進む。
  const seekInside = async (to) => {
    const ranges = await waitForBuffered(page, to + 1)
    if (!ranges.some(([start, end]) => start <= to && to < end)) {
      throw new Error(`${name} ⑥: バッファに穴が空いて ${to} 秒へ進めない（${JSON.stringify(ranges)}）`)
    }
    await page.evaluate((at) => { document.querySelector('video').currentTime = at }, to)
    return ranges
  }
  for (const to of [6, 14, 22]) await seekInside(to)
  const ranges = await seekInside(TONE_CHANGE_AT - 1.5)
  await page.waitForFunction(() => !document.querySelector('video').seeking, undefined, { timeout: 10_000 })
  const from = await page.evaluate(() => performance.now())
  await sleep(1000)
  const before = await soundSince(page, 'sub', from)
  if (before.latencyMs === null) ng.push(`${name} ⑥: 副音声に替わっていない`)
  await sleep(1500)
  const heardAt = await mainToneFrom(page, from)
  log(`  放送の ${TONE_CHANGE_AT} 秒で変わる音: 再生位置 ${heardAt?.toFixed(2) ?? '—'} 秒、バッファ ${JSON.stringify(ranges)}`)
  if (heardAt === null || heardAt < TONE_CHANGE_AT - 0.05 || heardAt > TONE_CHANGE_AT + TONE_CHANGE_TOLERANCE) {
    ng.push(`${name} ⑥: 放送の ${TONE_CHANGE_AT} 秒で変わる音が、再生位置 ${heardAt?.toFixed(2) ?? '—'} 秒で聞こえる`)
  }
  if (ranges.length !== 1) ng.push(`${name} ⑥: バッファに穴が空いた（${JSON.stringify(ranges)}）`)
  await page.close()
}

const browser = await launchBrowser('chromium', { channel: 'chrome' })
try {
  for (const fixture of FIXTURES) await checkFixture(browser, fixture)
  for (const fixture of RATE_FIXTURES) {
    // 穴が空いた時点で打ち切る。もう一方の向きの判定は続ける。
    await checkRates(browser, fixture).catch((err) => ng.push(err instanceof Error ? err.message : String(err)))
  }
} catch (err) {
  ng.push(`例外: ${err instanceof Error ? err.message : String(err)}`)
}
await finish(ng, browser)
