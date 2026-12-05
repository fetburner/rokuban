// ライブの音声切替（二重音声の主 / 副。issue #870。E17-9 で放送 TS の中継に替えた）の受け入れ判定。
// jsdom では測れないものだけをここで見る（e2e/README.md）: 実ブラウザが、アプリのセレクタに従って
// 中継の TS の音声を本当に切り替えること。音声は 2 本の別の音声 PID（主 440 Hz / 副 880 Hz）で、
// 左右とも同じ音を流す。
//
// **mirakc も DB も要らない。** `/api/**` は page.route で差し替える（subtitles.mjs と同じ手）。
// 中継（`.../live/stream`）は Node の HTTP サーバーへ向け、ffmpeg で 1 回だけ作った TS（tmpdir にキャッシュ）を
// **実時間で**流す。`route.fulfill` で丸ごと返すと player が入力を一気に先まで変換し、音声の切替が
// 「いま変換している位置」へ再生が届くまで（録画では先読みの分だけ）効かないので、実際の中継の形にする。
//
// 判定（実 Chrome。WebAudio で左右の周波数を見る）:
//   ① 標準（何も選ばない）→ 440/440、副音声 → 880/880、主音声 → 440/440、副音声 → 880/880。
//      切替の間に中継の新しい要求が出ないこと（切替はトラックの選択だけ）
//   ② 別のページで `?audio=sub` を付けて開くと、最初から 880/880
//
// 音声の選択は player の中だけで効き、サーバーには送らない（`applyTsAudio`）。
//
//   cd web && pnpm build
//   E2E_URL=http://localhost:4173 node e2e/run.mjs live-audio
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ListServicesResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  relayRouteFor,
  startRelay,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const SITE = 'default'
const NETWORK_ID = 1
const SERVICE_ID = 9201
const COMPOSITE_ID = NETWORK_ID * 100_000 + SERVICE_ID
// 1 つのトラックを聴き続ける時間。中継の TS は実時間で流れ、末尾で終わる（ループしない）。
// 判定が終わるまでに終わらない長さにする（終わると player は終わりの扱いで中立のエラーを出す）。
const DWELL_MS = 5_000
const TS_SECONDS = 150
const ng = []
const skipped = []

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

let ffmpegAvailable = true
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
} catch {
  ffmpegAvailable = false
}
if (!ffmpegAvailable) {
  skipped.push('①② ffmpeg が無いため中継の TS を生成できず測れない')
  log('\n=== 測れなかった項目 ===')
  skipped.forEach((s) => log('  SKIP: ' + s))
  await finish(ng, null)
}

const tsBody = readFileSync(ensureAudioTs(path.join(os.tmpdir(), 'rokuban-e2e-live-audio', `dual-${TS_SECONDS}s.ts`)))

log('\n=== ① 実 Chrome: セレクタに従って音声が替わり、中継の要求は増えない ===')
{
  let browser = null
  try {
    browser = await launchBrowser('chromium', {
      channel: 'chrome',
      args: ['--autoplay-policy=no-user-gesture-required'],
    })
  } catch {
    browser = null
  }
  if (!browser) {
    skipped.push('① ② 実 Chrome（channel chrome）が無いため測れない（bundled Chromium は AAC 非対応）')
  } else {
    const relay = await startRelay(tsBody, TS_SECONDS, { loop: false })
    try {
      const page = await openLivePage(browser, relay, '')
      const streamLog = { count: 0 }
      page.on('request', (req) => {
        if (req.url().includes('/live/stream')) streamLog.count++
      })
      // 何も選ばない（標準）は主音声と同じ 440/440 が鳴る
      await startPlaybackWithAnalyser(page, 440, 440)

      // 期待値は (L, R) の周波数。主 440/440・副 880/880・標準（何も選ばない）は主と同じ 440/440。
      // 左右の組み合わせを変えたいときは選択を変えるのではなく、ここの期待値を直す。
      const steps = [
        ['', '標準', [440, 440]],
        ['sub', '副音声', [880, 880]],
        ['main', '主音声', [440, 440]],
        ['sub', '副音声（戻る）', [880, 880]],
      ]
      const before = streamLog.count
      for (const [value, label, [wantL, wantR]] of steps) {
        const ahead = await page.evaluate(() => {
          const v = document.querySelector('video')
          const b = v.buffered
          return { t: Number(v.currentTime.toFixed(2)), end: b.length > 0 ? Number(b.end(b.length - 1).toFixed(2)) : null }
        })
        log(`  [先読み] ${label} の直前: currentTime ${ahead.t}、buffered 終端 ${ahead.end}、先読み ${ahead.end === null ? '—' : (ahead.end - ahead.t).toFixed(2)} 秒`)
        await selectLiveAudio(page, value)
        const got = await waitForChannels(page, wantL, wantR, 12_000)
        if (!got.ok) {
          ng.push(
            `① ${label}: 12 秒待っても L/R = ${got.last.L}/${got.last.R} Hz（want ${wantL}/${wantR}）、` +
              `currentTime ${got.startTime} → ${got.last.t}${got.stalled ? '（再生が止まっている）' : ''}`,
          )
          continue
        }
        await new Promise((r) => setTimeout(r, DWELL_MS))
        const held = await page.evaluate(() => window.__measure())
        if (Math.abs(held.L - wantL) > 12 || Math.abs(held.R - wantR) > 12 || held.t - got.last.t < DWELL_MS / 2000) {
          ng.push(`① ${label}: 切り替わった後 ${DWELL_MS} ms で L/R = ${held.L}/${held.R} Hz、currentTime ${got.last.t} → ${held.t}（保てていない）`)
          continue
        }
        log(`  OK: ${label} → L/R = ${got.last.L}/${got.last.R} Hz（${got.elapsed} ms）、${DWELL_MS} ms 保持`)
      }
      if (streamLog.count !== before) {
        ng.push(`① 音声の切替で中継の要求が ${streamLog.count - before} 件増えた。切替はトラックの選択だけのはず`)
      } else {
        log('  OK: 切替の間に中継の新しい要求は無い')
      }
      await page.context().close()

      log('\n=== ② 実 Chrome: ?audio=sub で開くと最初から副音声 ===')
      const subPage = await openLivePage(browser, relay, '&audio=sub')
      await startPlaybackWithAnalyser(subPage, 880, 880)
      log('  OK: ?audio=sub で開いて最初から 880/880')
      await subPage.context().close()
      if (relay.connections.some((c) => c.ended)) {
        ng.push(`①② 中継の TS（${TS_SECONDS} 秒）が判定の途中で終わった。判定の長さに足りない（終わると player は中立のエラーを出す）`)
      }
    } catch (err) {
      ng.push(`①② の検証中に例外が発生した: ${err.message}`)
    } finally {
      relay.stop()
      await browser.close()
    }
  }
}

log('\n=== 測れなかった項目 ===')
if (skipped.length === 0) log('  なし')
else skipped.forEach((s) => log('  SKIP: ' + s))

await finish(ng, null)

/** openLivePage は API を差し替え、中継を `relay` へ向けてライブ画面を開く。`extraQuery` は `&audio=sub` のような追加の query。 */
async function openLivePage(browser, relay, extraQuery) {
  const context = await browser.newContext({ viewport: { width: 960, height: 640 } })
  const page = await context.newPage()
  await installApiStubs(page, async ({ path: p, json }) => {
    if (p === '/api/sites') return json([SITE])
    if (p === '/api/capabilities') return json({ live: true, cmDetect: false })
    if (p === '/api/breakers') return json([])
    if (p === '/api/events') return json([])
    if (p === `/api/sites/${SITE}/services`) return json([liveService])
    return json([])
  })
  // 中継は実時間で流す。`/live/stream` の要求ごとに先頭から流し直す
  await page.route(
    `**/api/sites/${SITE}/networks/${NETWORK_ID}/services/${SERVICE_ID}/live/stream*`,
    relayRouteFor(relay),
  )
  await page.goto(`${URL_BASE}/live?service=${COMPOSITE_ID}${extraQuery}`, { waitUntil: 'networkidle' })
  return page
}

/** selectLiveAudio は「ライブ設定」の「音声」から選ぶ。`''` は標準（何も選ばない相当）。 */
async function selectLiveAudio(page, choice) {
  const label = choice === 'main' ? '主音声' : choice === 'sub' ? '副音声' : '標準'
  // 再生中に操作しないとバーが隠れる（usePlayerFrame）。ポインタを映像に載せて出してから押す。
  await page.getByTestId('recording-player-frame').hover()
  await page.getByRole('button', { name: 'ライブ設定' }).click()
  await page.getByRole('menuitem', { name: '音声', exact: true }).click()
  await page.getByRole('menuitemradio', { name: label, exact: true }).click()
}

/**
 * startPlaybackWithAnalyser は「再生」を押し、<video> の音を左右別の AnalyserNode に通す。
 * `wantL` / `wantR` の周波数が鳴るまで待つ。
 */
async function startPlaybackWithAnalyser(page, wantL, wantR) {
  await page.getByRole('button', { name: /再生/ }).click()
  await waitForVisibleVideo(page)
  await page.evaluate(async () => {
    const video = document.querySelector('video')
    const ctx = new AudioContext()
    const src = ctx.createMediaElementSource(video)
    const split = ctx.createChannelSplitter(2)
    const l = ctx.createAnalyser()
    const r = ctx.createAnalyser()
    l.fftSize = r.fftSize = 8192
    src.connect(split)
    split.connect(l, 0)
    split.connect(r, 1)
    src.connect(ctx.destination)
    await ctx.resume()
    const peak = (an) => {
      const b = new Float32Array(an.frequencyBinCount)
      an.getFloatFrequencyData(b)
      let m = -Infinity
      let at = 0
      for (let i = 1; i < b.length; i++) if (b[i] > m) [m, at] = [b[i], i]
      return Math.round((at * ctx.sampleRate) / an.fftSize)
    }
    window.__measure = () => ({ L: peak(l), R: peak(r), t: Number(video.currentTime.toFixed(1)) })
    await video.play()
  })
  const got = await waitForChannels(page, wantL, wantR, 20_000)
  if (!got.ok) throw new Error(`再生が始まらない（want ${wantL}/${wantR}）: ${JSON.stringify(got.last)}`)
}

// waitForVisibleVideo はプレイヤーが読み込みを終えるのを待つ。失敗したらプレイヤーの
// 表示（エラー文言）を添えて落とす --- タイムアウトだけでは原因が分からない。
async function waitForVisibleVideo(page) {
  try {
    await page.locator('video').waitFor({ timeout: 15000 })
  } catch (err) {
    const text = await page.locator('main').innerText().catch(() => '')
    throw new Error(`プレイヤーが再生状態にならない。画面: ${text.slice(0, 300)}`, { cause: err })
  }
}

async function waitForChannels(page, wantL, wantR, timeoutMs) {
  const start = Date.now()
  const first = await page.evaluate(() => window.__measure())
  let last = first
  while (Date.now() - start < timeoutMs) {
    last = await page.evaluate(() => window.__measure())
    // FFT のビン幅は 48000 / 8192 ≈ 5.9Hz
    if (Math.abs(last.L - wantL) <= 12 && Math.abs(last.R - wantR) <= 12) {
      return { ok: true, last, elapsed: Date.now() - start }
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  return { ok: false, last, startTime: first.t, stalled: last.t - first.t < timeoutMs / 2000 }
}

// ensureAudioTs は映像と、音声 2 本（左右とも 440 Hz / 880 Hz の AAC）の MPEG-2 TS を作る（キャッシュ）。
// 1 本目が主、2 本目が副。二重音声（dual mono）ではなく、別の音声 PID として持つ。
function ensureAudioTs(file) {
  if (existsSync(file)) return file
  mkdirSync(path.dirname(file), { recursive: true })
  log(`中継に返す TS を生成中... (${file})`)
  execFileSync('ffmpeg', [
    '-hide_banner', '-nostats', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
    '-t', String(TS_SECONDS),
    '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-c:v', 'mpeg2video', '-b:v', '500k', '-g', '15', '-bf', '2', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '2',
    '-f', 'mpegts', file,
  ], { stdio: 'ignore' })
  return file
}
