// e2e-needs: db-state
// ライブ視聴の中継（`GET .../live/stream`）の受け入れ判定。実 Chrome で実再生する。
// 中継の応答は放送 TS をそのまま返すので、フィクスチャは ffmpeg で作った MPEG-2 TS を
// page.route で配る（録画の原本 TS と同じく、実録画は使わない）。
//
// 判定:
//   ① 再生元は中継の URL 1 本（`/live/stream`）で、playlist は要求しない
//   ③ 実 Chrome で再生が進む（currentTime が進み、videoWidth > 0）
//   ④ チャンネルを切り替えると、旧チャンネルの中継へ要求しない
//   ⑤ 503（本文つき）は容量のエラー文言になり、再読み込みで復帰する
//   ⑦ 応答が終わると（入力の終わり）、無言で止まらずエラー表示と再読み込みが出る
//
// 前提:
//   - rokuban サーバーが起動していて、E2E_URL の site に E2E_LIVE_SERVICE_A /
//     E2E_LIVE_SERVICE_B の 2 つの serviceId が epg_services にある（docs/runbook/live.md §②）
//   - E2E_LIVE_NETWORK_ID がその行の network_id と一致している（既定 1）
//   - ffmpeg が PATH にある（フィクスチャ TS の生成に使う）
//
// 使い方:
//   E2E_LIVE_NETWORK_ID=1 E2E_LIVE_SERVICE_A=9001 E2E_LIVE_SERVICE_B=9002 node e2e/run.mjs live
//
// 未移行（この判定には無い）: ⑧ 離脱（チャンネル切替・ページ離脱で中継の要求が中断される）は、
// page.route が応答を即座に全量返すため中断を作れず、ここでは測らない。
import { existsSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureBroadcastTs, launchBrowser, log, verifyBundleMatchesOrExit } from './lib.mjs'

const BASE_URL = process.env.E2E_URL ?? 'http://localhost:40773'
const SITE = process.env.E2E_LIVE_SITE ?? 'default'
const SERVICE_A = process.env.E2E_LIVE_SERVICE_A ?? '9001'
const SERVICE_B = process.env.E2E_LIVE_SERVICE_B ?? '9002'
const NETWORK_ID = process.env.E2E_LIVE_NETWORK_ID ?? '1'

const ng = []
const skipped = []

if (!existsSync(path.join(os.tmpdir(), 'rokuban-e2e-live-relay'))) mkdirSync(path.join(os.tmpdir(), 'rokuban-e2e-live-relay'))
const longTs = ensureBroadcastTs(path.join(os.tmpdir(), 'rokuban-e2e-live-relay', 'live-40s.ts'), 40)
const shortTs = ensureBroadcastTs(path.join(os.tmpdir(), 'rokuban-e2e-live-relay', 'live-6s.ts'), 6)
const { readFileSync } = await import('node:fs')
const longBody = readFileSync(longTs)
const shortBody = readFileSync(shortTs)

// ⓪ 配っている bundle が dist/ の現物と一致するか（web/e2e/README.md 参照）。
await verifyBundleMatchesOrExit(BASE_URL, ng)

/**
 * resolveServiceId は SI の (networkId, serviceId) から `?service=` に載せる `Service.id` を、
 * 実際の `GET /api/sites/{site}/services` から引く（合成規則をここで複製しない）。
 */
async function resolveServiceId(serviceId) {
  const res = await fetch(`${BASE_URL}/api/sites/${encodeURIComponent(SITE)}/services`)
  if (!res.ok) throw new Error(`サービス一覧を取得できない (${res.status})`)
  const services = await res.json()
  const hit = services.find((s) => s.networkId === Number(NETWORK_ID) && s.serviceId === Number(serviceId))
  if (!hit) throw new Error(`networkId=${NETWORK_ID} serviceId=${serviceId} がサービス一覧に無い（DB とenv の食い違い）`)
  return hit.id
}

const SERVICE_ID_A = await resolveServiceId(SERVICE_A)
const SERVICE_ID_B = await resolveServiceId(SERVICE_B)
const streamPath = (serviceId) => `/api/sites/${SITE}/networks/${NETWORK_ID}/services/${serviceId}/live/stream`

/** openLive は中継の要求を記録しつつ、body の TS を返す route を張って /live を開く。 */
async function openLive(browser, { serviceId, respond }) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const requests = []
  await page.route('**/api/capabilities', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ live: true, cmDetect: false }) }),
  )
  await page.route('**/live/stream*', (route) => {
    const url = new URL(route.request().url())
    requests.push({ path: url.pathname, at: Date.now() })
    return respond(route)
  })
  await page.goto(`${BASE_URL}/live?service=${serviceId}&site=${SITE}`, { waitUntil: 'domcontentloaded' })
  return { page, requests }
}

/**
 * pressPlayInPlayer は読み込まれた player の「再生」（操作バー）を押す。ライブは自動再生しない。
 * 読み込みの後に押すので、映像が出る前の待ちも含む。
 */
async function pressPlayInPlayer(page) {
  const play = page.getByRole('button', { name: '再生', exact: true })
  await play.waitFor({ timeout: 15000 })
  await play.click()
}

/** startPlayback は選択中のチャンネルを「再生」で視聴開始し、操作バーの「再生」を押す。 */
async function startPlayback(page) {
  await page.getByRole('button', { name: /を再生$/ }).click()
  await pressPlayInPlayer(page)
}

const videoState = (page) =>
  page.evaluate(() => {
    const v = document.querySelector('video')
    return v ? { currentTime: v.currentTime, paused: v.paused, width: v.videoWidth, ended: v.ended } : null
  })

const serveTs = (body) => (route) => route.fulfill({ status: 200, contentType: 'video/MP2T', body })

const browser = await launchBrowser('chromium', { channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] })
try {
  // ① ③ 再生元は中継の URL 1 本で、playlist を要求せず、実際に再生が進む。
  log('\n=== ① ③ 中継 1 本で再生が進む（実 Chrome） ===')
  {
    const { page, requests } = await openLive(browser, { serviceId: SERVICE_ID_A, respond: serveTs(longBody) })
    try {
      await startPlayback(page)
      await page.waitForFunction(() => {
        const v = document.querySelector('video')
        return v && v.currentTime > 1 && v.videoWidth > 0
      }, null, { timeout: 30000 }).catch(() => {})
      const state = await videoState(page)
      if (!state || state.currentTime <= 1 || state.width <= 0) ng.push(`① ③ 再生が進まない（${JSON.stringify(state)}）`)
      const streams = requests.filter((r) => r.path === streamPath(SERVICE_A))
      if (streams.length === 0) ng.push(`① 中継の要求が無い（要求 ${JSON.stringify(requests)}）`)
      if (requests.some((r) => r.path.includes('playlist.m3u8'))) ng.push('① playlist を要求した（HLS の名残）')
      const label = await page.getByTestId('live-source-label').count()
      if (label === 0) ng.push('① ライブのラベルが出ていない')
      // 計器は先読みの数値を出す（buffered が空なら「—」）。
      const diag = await page.getByTestId('live-diagnostics').textContent({ timeout: 5000 }).catch(() => null)
      if (diag === null || !diag.startsWith('先読み')) ng.push(`① 計器の先読みが出ていない（${JSON.stringify(diag)}）`)
      else log(`  OK: 計器 ${diag}`)
    } finally {
      await page.close()
    }
  }

  // ④ チャンネルを切り替えると、旧チャンネルの中継へ要求しない。
  log('\n=== ④ チャンネル切替後、旧チャンネルへ要求しない ===')
  {
    const { page, requests } = await openLive(browser, { serviceId: SERVICE_ID_A, respond: serveTs(longBody) })
    try {
      await startPlayback(page)
      await page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) > 0.5, null, { timeout: 30000 }).catch(() => {})
      const switchedAt = Date.now()
      await page.locator(`a[href*="service=${SERVICE_ID_B}"]`).first().click()
      await page.waitForTimeout(2000)
      const afterSwitch = requests.filter((r) => r.at > switchedAt && r.path === streamPath(SERVICE_A))
      if (afterSwitch.length > 0) ng.push(`④ 切替後も旧チャンネルへ要求した（${afterSwitch.length} 件）`)
    } finally {
      await page.close()
    }
  }

  // ⑤ 503 は容量の文言になり、再読み込みで復帰する。
  log('\n=== ⑤ 503 で容量の文言、再読み込みで復帰 ===')
  {
    let fail = true
    const { page } = await openLive(browser, {
      serviceId: SERVICE_ID_A,
      respond: (route) => (fail ? route.fulfill({ status: 503, contentType: 'text/plain', body: 'テスト用の混雑' }) : serveTs(longBody)(route)),
    })
    try {
      await startPlayback(page)
      await page.getByText('いま視聴できません', { exact: false }).waitFor({ timeout: 20000 }).catch(() => ng.push('⑤ 503 で容量の文言が出ない'))
      if (await page.getByText('テスト用の混雑').count() === 0) ng.push('⑤ 503 の本文が画面に出ていない')
      fail = false
      await page.getByRole('button', { name: '再読み込み', exact: true }).click()
      await pressPlayInPlayer(page)
      await page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) > 0.5, null, { timeout: 30000 }).catch(() => {})
      const state = await videoState(page)
      if (!state || state.currentTime <= 0.5) ng.push(`⑤ 再読み込みで再生が戻らない（${JSON.stringify(state)}）`)
    } finally {
      await page.close()
    }
  }

  // ⑦ 応答が終わると、無言で止まらずエラー表示と再読み込みが出る。
  log('\n=== ⑦ 応答の終わりでエラー表示と再読み込み ===')
  {
    const { page } = await openLive(browser, { serviceId: SERVICE_ID_A, respond: serveTs(shortBody) })
    try {
      await startPlayback(page)
      await page.getByText('ライブ視聴でエラーが発生しました。', { exact: false }).waitFor({ timeout: 30000 }).catch(() => ng.push('⑦ 応答の終わりでエラー表示が出ない（無言で止まった可能性）'))
      if (await page.getByRole('button', { name: '再読み込み', exact: true }).count() === 0) ng.push('⑦ 応答の終わりで再読み込みが出ない')
    } finally {
      await page.close()
    }
  }
} finally {
  await browser.close()
}

log('\n=== 結果 ===')
if (ng.length === 0) log('  すべて期待どおり')
else ng.forEach((f) => log('  NG: ' + f))
if (skipped.length > 0) {
  log('  未測定（NG ではない）:')
  skipped.forEach((s) => log('    - ' + s))
}

process.exit(ng.length === 0 ? 0 : 1)
