// e2e-needs: db-state
// ライブ視聴（放送 TS の中継）の受け入れ判定。jsdom では測れないものだけをここで見る
// （e2e/README.md）。HLS は使わない --- 中継（`/api/sites/{site}/networks/{n}/services/{s}/live/stream`）
// は、このスクリプトの小さな Node サーバーへ page.route で向け直す。Node 側で、配る量・途中で
// 切るか・503 を返すか・要求の切断を見る。
//
// 判定（すべて実 Chrome）:
//   ⓪ 配っている bundle が dist/ の現物と一致する
//   A  再生が進み、画面の「先読みN秒」が数値になる
//   B1 中継の応答が正常に終わると（completed）失敗として扱い、エラー表示と再読み込みを出す
//   B2 応答が途中で切れると（error）同じくエラー表示と再読み込みを出す
//   C  中継が 503 なら容量のエラーと本文を出す
//   D  チャンネルを切り替えると、旧チャンネルの中継の要求が閉じられる（新しい要求は開く）
//   E  クライアント側の遷移（番組表へのリンク）で、視聴中の中継の要求が閉じられる
//
// 前提:
//   - rokuban サーバーが起動していて、E2E_URL の site に E2E_LIVE_SERVICE_A / B の 2 行が
//     epg_services にある（DB へ直接 INSERT すれば足りる。docs/runbook/live.md §②）
//   - E2E_LIVE_NETWORK_ID がその 2 行の network_id と一致している（既定 1）
//   - ffmpeg が PATH にある（合成 TS の生成に使う。生成は初回だけで、以降は tmpdir にキャッシュされる）
//
// 使い方:
//   E2E_LIVE_NETWORK_ID=1 E2E_LIVE_SERVICE_A=9001 E2E_LIVE_SERVICE_B=9002 node e2e/run.mjs live
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { ensureBroadcastTs, finish, launchBrowser, log, verifyBundleMatchesOrExit } from './lib.mjs'

const BASE_URL = process.env.E2E_URL ?? 'http://localhost:40773'
const SITE = process.env.E2E_LIVE_SITE ?? 'default'
const SERVICE_A = process.env.E2E_LIVE_SERVICE_A ?? '9001'
const SERVICE_B = process.env.E2E_LIVE_SERVICE_B ?? '9002'
const NETWORK_ID = process.env.E2E_LIVE_NETWORK_ID ?? '1'
const RELAY_PORT = Number(process.env.E2E_LIVE_RELAY_PORT ?? 18490)

const TITLE_CAPACITY = 'いま視聴できません（チューナー不足または同時視聴数の上限）。'
const TITLE_OTHER = 'ライブ視聴でエラーが発生しました。'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ng = []

// ⓪ 配っている bundle が dist/ の現物と一致するか（web/e2e/README.md 参照）。
await verifyBundleMatchesOrExit(BASE_URL, ng)

/**
 * resolveServiceId は SI の (networkId, serviceId) から `?service=` に載せる `Service.id` を求める。
 * 合成規則をここで複製せず、`GET /api/sites/{site}/services` の行を引く（issue #438）。
 */
async function resolveServiceId(networkId, serviceId) {
  const url = `${BASE_URL}/api/sites/${SITE}/services`
  const res = await fetch(url).catch((cause) => {
    throw new Error(`${url} に接続できない（サーバーを起動しているか確認する）`, { cause })
  })
  if (!res.ok) throw new Error(`${url} が ${res.status} を返した（E2E_LIVE_SITE=${SITE} を確認する）`)
  const services = await res.json()
  const match = services.find(
    (s) => String(s.networkId) === String(networkId) && String(s.serviceId) === String(serviceId),
  )
  if (match === undefined) {
    throw new Error(
      `E2E_LIVE_NETWORK_ID=${networkId} / serviceId=${serviceId} が GET /api/sites/${SITE}/services に見つからない` +
        '（docs/runbook/live.md §② の投入例と E2E_LIVE_NETWORK_ID を確認する）',
    )
  }
  return match.id
}

const SERVICE_ID_A = await resolveServiceId(NETWORK_ID, SERVICE_A)
const SERVICE_ID_B = await resolveServiceId(NETWORK_ID, SERVICE_B)

// 合成 TS（60 秒）。中継はこのファイルを実時間の速度で配る。
const FIXTURE = ensureBroadcastTs(path.join(os.tmpdir(), 'rokuban-e2e-live-relay', 'broadcast-60s.ts'), 60)
const FIXTURE_BYTES = statSync(FIXTURE).size
const FIXTURE_FD = openSync(FIXTURE, 'r')
const CHUNK = 47000 // 188 の倍数
const LIVE_BYTES_PER_MS = FIXTURE_BYTES / 60_000

/** relay は中継サーバーの状態。mode を変えると次の要求から効く。open は開いている要求。 */
const relay = { mode: 'live', requests: [] }

async function sendRange(res, from, to) {
  for (let off = from; off < to && !res.destroyed; off += CHUNK) {
    const len = Math.min(CHUNK, to - off)
    const buf = Buffer.alloc(len)
    readSync(FIXTURE_FD, buf, 0, len, off)
    if (!res.write(buf)) await once(res, 'drain')
  }
}

const relayServer = createServer(async (req, res) => {
  const request = { path: req.url.split('?')[0], closed: false }
  relay.requests.push(request)
  res.on('close', () => { request.closed = true })
  if (relay.mode === 'status503') {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('チューナーが空いていません')
    return
  }
  res.writeHead(200, { 'content-type': 'video/MP2T', 'cache-control': 'no-store' })
  if (relay.mode === 'end') {
    // 正常な終わり: 全体を配って閉じる（player は completed になる）
    await sendRange(res, 0, FIXTURE_BYTES)
    if (!res.destroyed) res.end()
    return
  }
  if (relay.mode === 'cut') {
    // 途中で切る: 前半だけを送り、1 秒後に接続を破棄する（player は error になる）
    await sendRange(res, 0, Math.floor(FIXTURE_BYTES * 0.4))
    setTimeout(() => res.destroy(), 1000)
    return
  }
  // live: 実時間の速度で配り、最後まで行っても閉じない
  const start = Date.now()
  for (let off = 0; off < FIXTURE_BYTES && !res.destroyed; off += CHUNK) {
    const wait = start + off / LIVE_BYTES_PER_MS - Date.now()
    if (wait > 0) await sleep(wait)
    await sendRange(res, off, Math.min(off + CHUNK, FIXTURE_BYTES))
  }
})
await new Promise((resolve) => relayServer.listen(RELAY_PORT, '127.0.0.1', resolve))

/** waitUntil は条件が真になるまで待つ。届かなければ false を返す（呼び出し側が NG にする）。 */
async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(100)
  }
  return predicate()
}

/** countStreamRequests は SI の serviceId へ今までに来た中継の要求の件数（閉じたものも含む）。 */
const countStreamRequests = (serviceSI) =>
  relay.requests.filter((r) => r.path === `/api/sites/${SITE}/networks/${NETWORK_ID}/services/${serviceSI}/live/stream`).length

/** openStreamOf は SI の serviceId の中継要求で、まだ閉じていないもの（無ければ undefined）。 */
const openStreamOf = (serviceSI) =>
  relay.requests.find((r) => !r.closed && r.path === `/api/sites/${SITE}/networks/${NETWORK_ID}/services/${serviceSI}/live/stream`)

async function runChromiumChecks(browser) {
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
  await page.route('**/api/capabilities', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ live: true, cmDetect: false }) }),
  )
  // 中継の要求は Node の中継サーバーへ向ける（パスとクエリは保つ）
  await page.route(/\/api\/sites\/[^/]+\/networks\/\d+\/services\/\d+\/live\/stream/, (route) => {
    const u = new URL(route.request().url())
    return route.continue({ url: `http://127.0.0.1:${RELAY_PORT}${u.pathname}` })
  })

  // 選択の「再生」は中継の要求とプレイヤーを作るだけで、映像は止まったまま始まる（現仕様。
  // 利用者はプレイヤーの「再生」を押す。報告事項）。判定は映像が動く状態から始める。
  const openLive = async (serviceId) => {
    await page.goto(`${BASE_URL}/live?service=${serviceId}`, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: /再生/ }).click()
    await page.locator('video').waitFor({ state: 'attached', timeout: 15_000 })
    await page.locator('button[aria-label="再生"]').click()
  }

  // --- ⓪' 選択と視聴開始の分離 ---
  // チャンネルを直開きしても、「再生」を押すまで中継の要求は出ない。選ばれたのは要求した id。
  // 直開きは B で行う（A だと、既定の「番組を持つ先頭」へのフォールバックと区別できない）。
  log("\n=== ⓪' 選択と視聴開始の分離（直開き B） ===")
  relay.mode = 'live'
  await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_B}`, { waitUntil: 'networkidle' })
  const requestsBeforePlay = countStreamRequests(SERVICE_B)
  if (requestsBeforePlay !== 0) ng.push(`⓪' 再生を押す前に中継の要求が ${requestsBeforePlay} 件出ている`)
  // 選択中のチャンネルのリンクだけを数える（ナビの「ライブ」にも aria-current が付く）
  const current = page.locator('a[href*="service="][aria-current="page"]')
  const currentCount = await current.count()
  if (currentCount !== 1) {
    ng.push(`⓪' aria-current="page" が ${currentCount} 件（1 件のはず）`)
  } else {
    const href = await current.first().evaluate((el) => el.closest('a')?.getAttribute('href') ?? el.getAttribute('href') ?? '')
    if (!href.includes(`service=${SERVICE_ID_B}`)) ng.push(`⓪' 選ばれたチャンネルの href が要求した id を含まない（${href}）`)
  }
  await page.getByRole('button', { name: /再生/ }).click()
  const startedAfterPlay = await waitUntil(() => countStreamRequests(SERVICE_B) === 1, 15_000)
  if (!startedAfterPlay) ng.push('⓪\' 「再生」を押しても中継の要求が 1 件出ない')

  // --- A 再生と先読み ---
  log('\n=== A 再生と先読み ===')
  relay.mode = 'live'
  await openLive(SERVICE_ID_A)
  const advanced = await page.waitForFunction(
    () => {
      const video = document.querySelector('video')
      return video !== null && video.currentTime > 1
    },
    undefined,
    { timeout: 20_000 },
  ).then(() => true, () => false)
  if (!advanced) ng.push('A 再生が 1 秒を超えて進まない（中継の映像が再生されていない）')
  const bufferLabel = page.getByText(/先読み\d+秒/).first()
  const numericBuffer = await bufferLabel.waitFor({ timeout: 10_000 }).then(() => true, () => false)
  if (!numericBuffer) ng.push('A 画面の「先読みN秒」が数値にならない')
  log(`  先読み表示: ${numericBuffer ? await bufferLabel.innerText() : '（なし）'}`)

  // --- B1 正常な終わり（completed）は失敗 ---
  log('\n=== B1 中継の応答が正常に終わる（completed） ===')
  relay.mode = 'end'
  await openLive(SERVICE_ID_A)
  // 中継は全体を一度に配る。失敗表示は再生が合成 TS の末尾（約 60 秒）まで進んでから出るので待ち時間を長くとる
  const endedWithError = await page.getByText(TITLE_OTHER).waitFor({ timeout: 90_000 }).then(() => true, () => false)
  if (!endedWithError) ng.push('B1 中継の応答が終わっても（completed）エラー表示が出ない')
  if (endedWithError && !(await page.getByRole('button', { name: '再読み込み' }).isVisible())) {
    ng.push('B1 エラー表示に「再読み込み」が無い')
  }

  // --- B2 応答が途中で切れる（error） ---
  log('\n=== B2 中継の応答が途中で切れる（error） ===')
  relay.mode = 'cut'
  await openLive(SERVICE_ID_A)
  const cutWithError = await page.getByText(TITLE_OTHER).waitFor({ timeout: 40_000 }).then(() => true, () => false)
  if (!cutWithError) ng.push('B2 応答が途中で切れてもエラー表示が出ない')
  // 再生していた後の失敗なので、「再読み込み」で再生が戻る（再生中に失敗したときの復帰）
  relay.mode = 'live'
  await page.getByRole('button', { name: '再読み込み' }).click()
  const resumedAfterCut = await page.waitForFunction(
    () => {
      const video = document.querySelector('video')
      return video !== null && video.currentTime > 1 && !video.paused
    },
    undefined,
    { timeout: 20_000 },
  ).then(() => true, () => false)
  if (!resumedAfterCut) ng.push('B2 再生中の失敗の後に「再読み込み」しても再生が戻らない')

  // --- C 503 は容量のエラーと本文 ---
  log('\n=== C 中継が 503 ===')
  relay.mode = 'status503'
  await openLive(SERVICE_ID_A)
  const capacity = await page.getByText(TITLE_CAPACITY).waitFor({ timeout: 20_000 }).then(() => true, () => false)
  if (!capacity) ng.push('C 503 で容量のエラーが出ない')
  if (capacity && !(await page.getByText('チューナーが空いていません').isVisible())) {
    ng.push('C 503 の本文が画面に出ない')
  }
  // 再読み込みで中継を取り直す（旧 ⑤）: 中継が 200 を返すようになれば、要求がもう 1 件出て、容量のエラーが消える
  relay.mode = 'live'
  const before503Reload = countStreamRequests(SERVICE_A)
  await page.getByRole('button', { name: '再読み込み' }).click()
  const refetched = await waitUntil(() => countStreamRequests(SERVICE_A) > before503Reload, 15_000)
  if (!refetched) ng.push('C 503 の後に「再読み込み」しても中継を取り直さない')
  const clearedCapacity = await page.getByText(TITLE_CAPACITY).waitFor({ state: 'detached', timeout: 15_000 }).then(() => true, () => false)
  if (!clearedCapacity) ng.push('C 再読み込みで 200 が返っても容量のエラーが消えない')

  // --- D チャンネル切り替えで旧チャンネルの中継を閉じる。<video> は作り直さず、音量とミュートを保つ ---
  log('\n=== D チャンネル切り替え ===')
  relay.mode = 'live'
  await openLive(SERVICE_ID_A)
  const openedA = await waitUntil(() => openStreamOf(SERVICE_A) !== undefined, 15_000)
  if (!openedA) ng.push('D 旧チャンネルの中継が開かれない（前提が崩れている）')
  await page.evaluate(() => {
    const video = document.querySelector('video')
    video.volume = 0.3
    video.muted = true
    video.dataset.e2eKept = 'yes' // 同じ要素なら属性が残る（作り直されると消える）
  })
  await page.locator(`a[href*="service=${SERVICE_ID_B}"]`).first().click()
  const closedA = await waitUntil(() => openStreamOf(SERVICE_A) === undefined, 5_000)
  if (!closedA) ng.push('D チャンネルを切り替えても、旧チャンネルの中継の要求が閉じられない')
  // 切り替えは選択だけで、新しいチャンネルの中継は「再生」を押してから開く（選択の同意。docs/frontend/live/selection.md）
  await page.getByRole('button', { name: /再生/ }).click()
  const openedB = await waitUntil(() => openStreamOf(SERVICE_B) !== undefined, 15_000)
  if (!openedB) ng.push('D 新しいチャンネルの中継が開かれない')
  const kept = await page.evaluate(() => {
    const video = document.querySelector('video')
    return { volume: video?.volume, muted: video?.muted, sameElement: video?.dataset.e2eKept === 'yes' }
  })
  log(`  切替後: volume=${kept.volume} muted=${kept.muted} 同じ <video>=${kept.sameElement}`)
  if (kept.volume !== 0.3) ng.push(`D 切替の後に音量が保たれない（${kept.volume}）`)
  if (kept.muted !== true) ng.push('D 切替の後にミュートが保たれない')
  if (!kept.sameElement) ng.push('D 切替で <video> が作り直された')

  // --- E クライアント側の遷移で中継を閉じる ---
  log('\n=== E 遷移 ===')
  relay.mode = 'live'
  await openLive(SERVICE_ID_A)
  await waitUntil(() => openStreamOf(SERVICE_A) !== undefined, 15_000)
  await page.locator('a[href="/programs"]').first().click()
  const closedOnNav = await waitUntil(() => openStreamOf(SERVICE_A) === undefined, 5_000)
  if (!closedOnNav) ng.push('E 番組表へ遷移しても、視聴中の中継の要求が閉じられない')

  await page.close()
}

const browser = await launchBrowser('chromium', { channel: 'chrome' })
try {
  await runChromiumChecks(browser)
} catch (err) {
  ng.push(`例外: ${err instanceof Error ? err.message : String(err)}`)
} finally {
  relayServer.close()
  closeSync(FIXTURE_FD)
}
await finish(ng, browser)
