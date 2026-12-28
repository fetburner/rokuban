// ライブの音声の主 / 副の切替の受け入れ判定。フィクスチャは音声 2 本で、二重音声（1 本の中の主 / 副）と、先読みが
// 長くたまる録画の切替は recording-audio.mjs が見る。jsdom では測れないものだけをここで見る（e2e/README.md）。
// 放送 TS の中継（`/live/stream`）を実時間の速度で配り、実 Chrome で「アプリのセレクタに従って
// 音声トラックが本当に替わること」を WebAudio で見る。
//
// フィクスチャ: 映像 MPEG-2 + 音声 AAC 2 本の TS。1 本目は 440 Hz、2 本目は 880 Hz で、どちらも
// 左右同じ音。標準と主は 1 本目（440）、副は 2 本目（880）を聴く。
//
// 判定:
//   ① 主 → 副 → 標準 → 主 と選び、選択肢を押してから 1 秒以内に、左右とも選んだ音だけになること。
//      その後 3 秒聴いて、前の音へ戻らず、音も映像も途切れないこと。再生が 2 度途切れた後に選ぶ
//   ② 切替の間に中継の要求が増えないこと（切替はトラックの選択だけで、中継を開き直さない）
//
// 使い方（サーバーも DB も要らない。API は page.route で差し替える）:
//   E2E_URL=http://localhost:4173 node e2e/run.mjs live-audio
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { ListServicesResponseItem } from '../src/api/zod.ts'
import { chooseAudio, ensureTwoStreamTs, position, soundSince, startToneRecorder } from './audio-switch.mjs'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const SITE = 'default'
const NETWORK_ID = 1
const SERVICE_ID = 9201
const COMPOSITE_ID = NETWORK_ID * 100_000 + SERVICE_ID
const RELAY_PORT = Number(process.env.E2E_LIVE_AUDIO_RELAY_PORT ?? 18492)
const DWELL_MS = 3000
// 選んでから聞こえるまでの上限。先読みを聴き終えてから替わる実装は、先読みが短いライブでも 1.3 秒ほどかかる。
const LATENCY_LIMIT_MS = 1000
const ng = []
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const liveService = {
  id: COMPOSITE_ID,
  networkId: NETWORK_ID,
  serviceId: SERVICE_ID,
  name: '二重音声テスト局',
  channelType: 'GR',
  channel: '99',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: false,
}

log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit([['service', ListServicesResponseItem, liveService]], ng)
await verifyBundleMatchesOrExit(URL_BASE, ng)

// フィクスチャ: 映像 + 音声 2 本（440 / 880 Hz、左右同じ）。キャッシュする。
const FIXTURE = ensureTwoStreamTs(path.join(os.tmpdir(), 'rokuban-e2e-live-audio', 'two-streams-120s.ts'), 120)
const FIXTURE_BYTES = statSync(FIXTURE).size
const FIXTURE_FD = openSync(FIXTURE, 'r')
const CHUNK = 47000
const BYTES_PER_MS = FIXTURE_BYTES / 120_000

// 中継: 実時間の速度で配り、最後まで行っても閉じない。要求は数える。切替の前に 2 度だけ配信を止め、再生を
// 途切れさせる。Chrome は途切れるたびに音声を先まで復号しておくようになり、そのままでは選んだ音が聞こえるのが遅くなる。
const STALLS_AT_MS = [3000, 5000]
const STALL_MS = 2500
const requests = []
const relay = createServer(async (req, res) => {
  requests.push({ path: req.url.split('?')[0], closed: false })
  const entry = requests.at(-1)
  res.on('close', () => { entry.closed = true })
  res.writeHead(200, { 'content-type': 'video/MP2T', 'cache-control': 'no-store' })
  let start = Date.now()
  const stalls = [...STALLS_AT_MS]
  for (let off = 0; off < FIXTURE_BYTES && !res.destroyed; off += CHUNK) {
    const wait = start + off / BYTES_PER_MS - Date.now()
    if (wait > 0) await sleep(wait)
    if (off / BYTES_PER_MS >= stalls[0]) {
      stalls.shift()
      await sleep(STALL_MS)
      start += STALL_MS
    }
    // 後始末で接続を閉じたあとは、ファイルを読まずに抜ける（閉じた fd の読み出しを防ぐ）
    if (res.destroyed) break
    const len = Math.min(CHUNK, FIXTURE_BYTES - off)
    const buf = Buffer.alloc(len)
    readSync(FIXTURE_FD, buf, 0, len, off)
    if (!res.write(buf)) await once(res, 'drain')
  }
})
await new Promise((resolve) => relay.listen(RELAY_PORT, '127.0.0.1', resolve))

const liveBase = `/api/sites/${SITE}/networks/${NETWORK_ID}/services/${SERVICE_ID}/live`

async function openLivePage(browser) {
  const page = await browser.newPage()
  await installApiStubs(page, async ({ path: p, json }) => {
    if (p === '/api/sites') return json([SITE])
    if (p === '/api/capabilities') return json({ live: true, cmDetect: false })
    if (p === '/api/breakers') return json([])
    if (p === '/api/events') return json([])
    if (p === `/api/sites/${SITE}/services`) return json([liveService])
    return json([])
  })
  await page.route(/\/api\/sites\/[^/]+\/networks\/\d+\/services\/\d+\/live\/stream/, (route) => {
    const u = new URL(route.request().url())
    return route.continue({ url: `http://127.0.0.1:${RELAY_PORT}${u.pathname}` })
  })
  await page.goto(`${URL_BASE}/live?service=${COMPOSITE_ID}`, { waitUntil: 'networkidle' })
  return page
}

const streamRequestsOfService = () => requests.filter((r) => r.path === `${liveBase}/stream`).length

async function startPlayback(page) {
  await page.getByRole('button', { name: /再生/ }).click()
  await page.locator('video').waitFor({ timeout: 15_000 })
  await page.evaluate(() => {
    window.__waits = 0
    document.querySelector('video').addEventListener('waiting', () => { window.__waits++ })
  })
  await startToneRecorder(page)
  await page.waitForFunction((stall) => document.querySelector('video').currentTime > stall + 1, STALLS_AT_MS.at(-1) / 1000, { timeout: 20_000 })
  const waits = await page.evaluate(() => window.__waits)
  log(`  切替の前に再生が途切れた回数: ${waits}`)
  if (waits < STALLS_AT_MS.length) ng.push(`配信を止めても再生が途切れない（${waits} 回。途切れた後の切替の判定になっていない）`)
}

async function runChecks(browser) {
  const page = await openLivePage(browser)
  await startPlayback(page)

  log('\n=== ① 音声の切替（主 → 副 → 標準 → 主） ===')
  for (const choice of ['main', 'sub', 'standard', 'main']) {
    const from = await position(page)
    const chosenAt = await chooseAudio(page, 'ライブ設定', choice)
    await sleep(LATENCY_LIMIT_MS + DWELL_MS)
    const heard = await soundSince(page, choice, chosenAt)
    const moved = (await position(page)) - from
    log(`  ${choice}: 遅れ ${heard.latencyMs ?? '—'} ms、前の音 ${heard.strayMs} ms、無音 ${heard.quietMs} ms、` +
      `フレームの間隔の最大 ${heard.frameGapMs} ms、再生は ${moved.toFixed(2)} 秒進んだ`)
    if (heard.latencyMs === null) {
      ng.push(`① ${choice}: 選んだ音にならない`)
      continue
    }
    if (heard.latencyMs > LATENCY_LIMIT_MS) ng.push(`① ${choice}: 選んだ音になるまで ${heard.latencyMs} ms（上限 ${LATENCY_LIMIT_MS} ms）`)
    if (heard.strayMs > 0) ng.push(`① ${choice}: 替わった後に前の音が ${heard.strayMs} ms 聞こえる`)
    if (heard.quietMs > 300) ng.push(`① ${choice}: 替わった後に音が ${heard.quietMs} ms 途切れる`)
    if (heard.frameGapMs > 1000) ng.push(`① ${choice}: 映像が ${heard.frameGapMs} ms 止まる`)
    if (moved < 2) ng.push(`① ${choice}: 切り替えの後に再生が進まない（${moved.toFixed(2)} 秒）`)
  }

  log('\n=== ② 中継の要求（切替で開き直さない） ===')
  const count = streamRequestsOfService()
  log(`  中継の要求: ${count} 件`)
  if (count !== 1) ng.push(`② 中継の要求が ${count} 件（1 件のはず。切替で開き直している）`)
  await page.close()
}

const browser = await launchBrowser('chromium', { channel: 'chrome' })
try {
  await runChecks(browser)
} catch (err) {
  ng.push(`例外: ${err instanceof Error ? err.message : String(err)}`)
} finally {
  relay.closeAllConnections()
  relay.close()
  closeSync(FIXTURE_FD)
}
await finish(ng, browser)
