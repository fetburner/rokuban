// e2e-needs: db-state
// ライブ視聴（放送 TS の中継）の受け入れ判定。jsdom では測れないものだけをここで見る
// （e2e/README.md）。HLS は使わない --- 中継（`/api/sites/{site}/networks/{n}/services/{s}/live/stream`）
// は、このスクリプトの小さな Node サーバーへ page.route で向け直す。Node 側で、配る量・途中で
// 切るか・503 を返すか・要求の切断を見る。
//
// 判定:
//   ⓪ 選択の「再生」を押すまで中継の要求が出ない。角を押すと要求が 1 件出る（当たり判定の広さも見る）。
//      直開き（B）で選ばれた id が効く（aria-current の件数と href）。⓪ は同梱の Chromium、他は実 Chrome で回す
//   A  再生が進み、画面の「先読みN秒」が数値になる
//   B1 中継の応答が正常に終わると（completed）失敗として扱い、エラー表示と再読み込みを出す
//   B2 応答が途中で切れると（error）同じくエラー表示。再読み込みの後は利用者が再生を押す
//   C  中継が 503 なら容量のエラーと本文を出す。再読み込みで中継を取り直す
//   D  チャンネルを切り替えると、旧チャンネルの中継の要求が閉じる。切り替えただけでは新チャンネルの要求は出ず、再生を押してから開く
//   E  クライアント側の遷移（番組表へのリンク）で、視聴中の中継の要求が閉じられる
//   #1022 ライブ番組の軸・最初から・全局番組・録画の軸・フレーム挙動（中継を配って判定する）
//
// 前提:
//   - rokuban サーバーが起動していて、E2E_URL の site に E2E_LIVE_SERVICE_A / B の 2 行が
//     epg_services にある（DB へ直接 INSERT すれば足りる。docs/runbook/live.md §②）
//   - E2E_LIVE_NETWORK_ID がその 2 行の network_id と一致している（既定 1）
//   - ffmpeg が PATH にある（合成 TS の生成に使う。生成は初回だけで、以降は tmpdir にキャッシュされる）
//
// 使い方:
//   E2E_LIVE_NETWORK_ID=1 E2E_LIVE_SERVICE_A=9001 E2E_LIVE_SERVICE_B=9002 node e2e/run.mjs live
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import {
  ensureBroadcastTs,
  fulfillRange,
  launchBrowser,
  log,
  recordingMedia,
  recordingTsUrl,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const BASE_URL = process.env.E2E_URL ?? 'http://localhost:40773'
const SITE = process.env.E2E_LIVE_SITE ?? 'default'
const SERVICE_A = process.env.E2E_LIVE_SERVICE_A ?? '9001'
const SERVICE_B = process.env.E2E_LIVE_SERVICE_B ?? '9002'
const NETWORK_ID = process.env.E2E_LIVE_NETWORK_ID ?? '1'
const RELAY_PORT = Number(process.env.E2E_LIVE_RELAY_PORT ?? 18490)
const ISSUE_1022_CAPTURE_DIR = process.env.E2E_LIVE_1022_CAPTURE_DIR
const FIXTURE_DIR = path.join(os.tmpdir(), 'rokuban-e2e-live-fixture')

const TITLE_CAPACITY = 'いま視聴できません（チューナー不足）。'
const TITLE_OTHER = 'ライブ視聴でエラーが発生しました。'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ng = []

// ⓪ 配っている bundle が dist/ の現物と一致するか（web/e2e/README.md 参照）。
await verifyBundleMatchesOrExit(BASE_URL, ng)

/**
 * resolveServiceId は SI の (networkId, serviceId) から `?service=` に載せる `Service.id` を求める。
 *
 * issue #438: 合成規則（`networkId * 100000 + serviceId`）をここで複製せず、
 * `GET /api/sites/{site}/services` の行を引いて `id` を使う。一致する行が無ければ、
 * DB への投入内容と env の食い違いを名指しして落とす（既定の「番組を持つ先頭」に
 * フォールバックして別のチャンネルを見たまま進むのを防ぐ）。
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

/** relay は中継サーバーの状態。mode を変えると次の要求から効く。requests は要求の記録（閉じたものを含む）。 */
const relay = { mode: 'live', requests: [], stopping: false }

async function sendRange(res, from, to) {
  for (let off = from; off < to && !res.destroyed && !relay.stopping; off += CHUNK) {
    const len = Math.min(CHUNK, to - off)
    const buf = Buffer.alloc(len)
    readSync(FIXTURE_FD, buf, 0, len, off)
    if (!res.write(buf)) await once(res, 'drain')
  }
}

const relayServer = createServer(async (req, res) => {
  const request = { path: req.url.split('?')[0], closed: false }
  relay.requests.push(request)
  res.on('close', () => {
    request.closed = true
    request.flushed = res.writableFinished
  })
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
  for (let off = 0; off < FIXTURE_BYTES && !res.destroyed && !relay.stopping; off += CHUNK) {
    const wait = start + off / LIVE_BYTES_PER_MS - Date.now()
    if (wait > 0) await sleep(wait)
    if (res.destroyed) break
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

const streamPathOf = (serviceSI) => `/api/sites/${SITE}/networks/${NETWORK_ID}/services/${serviceSI}/live/stream`
/** fixedStreamPath は 1022 節・フレーム節が使う固定の中継パス（site=default / network 1）。env の SITE・NETWORK_ID に依らない。 */
const fixedStreamPath = (serviceSI) => `/api/sites/default/networks/1/services/${serviceSI}/live/stream`

/** countStreamRequests は path へ今までに来た中継の要求の件数（閉じたものも含む）。 */
const countStreamRequests = (path) => relay.requests.filter((r) => r.path === path).length

/** openStreamOf は path の中継要求で、まだ閉じていないもの（無ければ undefined）。 */
const openStreamOf = (path) => relay.requests.find((r) => !r.closed && r.path === path)

/** routeStreams は中継の要求を Node の中継サーバーへ向ける（パスとクエリは保つ）。 */
async function routeStreams(page) {
  await page.route(/\/api\/sites\/[^/]+\/networks\/\d+\/services\/\d+\/live\/stream/, (route) => {
    const u = new URL(route.request().url())
    return route.continue({ url: `http://127.0.0.1:${RELAY_PORT}${u.pathname}` })
  })
}

/** routeCapabilities は、ライブが有効なデプロイとして能力 API を返す（config に依らない）。 */
async function routeCapabilities(page) {
  await page.route('**/api/capabilities', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ live: true, cmDetect: false }),
    }),
  )
}

/**
 * clickPlay は選択画面（issue #234 M7-1）の「再生」ボタンを押す。
 * 選択だけでは LivePlayer をマウントしない（中継の要求を出さない）。
 */
async function clickPlay(page) {
  await page.getByRole('button', { name: /再生/ }).click()
}

/**
 * runConsentCheck は⓪（選択と視聴開始の分離。issue #234 M7-1）を検証する。
 * 併せて `?service=<Service.id>`（issue #438）で直開きし、**要求した id が
 * 実際に選ばれたこと**を選択中の印（`aria-current="page"`）で確認する ---
 * ⓪ の残りは要求件数しか見ないので、この assert が無いと `SERVICE_ID_A` の
 * 解決先とフィクスチャの実際の選択が食い違ったまま緑になりうる。
 * `E2E_LIVE_NETWORK_ID` がフィクスチャの `network_id` と食い違う場合は、
 * この assert より前に `resolveServiceId`（宣言部）がサービス一覧に見つからず
 * 落ちる。
 *
 * この判定が本来見たいのは「チャンネルを選ぶだけでは中継の要求が飛ばない」
 * こと自体であり、映像の再生は要らない（bundled Chromium で測れる）。
 *
 * `web/e2e/README.md`「判定を足すときの規律」に沿って、要求件数の assert
 * （0 件であること）は、この判定を足す前の実装（チャンネルをタップした瞬間に
 * probe する版）で落ちることを確認済み。選択中の印の assert は、実サーバー +
 * 実 chromium に対して `pickInitialService` を `s.serviceId === requestedId` に
 * 変異させると落ちる（印が 2 件になり href も要求先と違う。exit 1）。
 *
 * **当たり判定の広さ（`previewBox.width < 600`）の assert は未実行。**
 * 旧実装（面全体が div で、中央の小さい <button> だけが aria-label を持つ）でも
 * 小ボタンにヒットしてしまうので、角を押す判定だけでは区別できない。幅で見れば
 * 旧実装 51px / 新実装 768px と割れる（Chromium、viewport 960x640 で実測）。
 */
async function runConsentCheck() {
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
    await routeCapabilities(page)
    // 実データは要らない --- 要求の有無だけを見る。中継は実際の TS を配る
    await routeStreams(page)

    // 同じ serviceId を持つ別 network が居る構成でも `Service.id`（合成 id）
    // なら正しい方が選ばれること（issue #291 の根。#438 で `?service=` に統一）を
    // 実ブラウザで踏む。
    //
    // **開くのは B。** 既定のフォールバック先（`pickInitialService` の「番組を
    // 持つ先頭」）と要求先が同じチャンネルだと、下の「選択中の印」の assert は
    // 「要求した id が効いた」と「一致に失敗して既定に落ちた」を区別できない。
    await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_B}`, {
      waitUntil: 'networkidle',
    })

    const requestsAfterOpen = countStreamRequests(streamPathOf(SERVICE_B))
    log(`  直開き直後の中継の要求数: ${requestsAfterOpen}`)
    if (requestsAfterOpen > 0) {
      ng.push(`⓪ 直開きだけで中継の要求が ${requestsAfterOpen} 件飛んだ（選択は再生ボタンで開始する契約に反する）`)
    }

    // **要求した `Service.id` が実際に選ばれたことを assert する。**
    // 一覧が描画されるのを待ってから数える --- 描画前に数えると「まだ描かれて
    // いない」を「印が付いていない」と取り違える（非同期の空虚な成功の逆）
    try {
      await page.waitForSelector('nav[aria-label="チャンネル一覧"] a', { timeout: 10000 })
    } catch {
      ng.push(
        '⓪ チャンネル一覧が描画されない（E2E_LIVE_SERVICE_A / _B が epg_services に' +
          '無い可能性。docs/runbook/live.md §② の投入例）',
      )
      return
    }
    const currentLinks = page.locator('nav[aria-label="チャンネル一覧"] a[aria-current="page"]')
    const currentCount = await currentLinks.count()
    const currentHref =
      currentCount > 0 ? ((await currentLinks.first().getAttribute('href')) ?? '') : ''
    log(`  選択中の印（aria-current="page"）: ${currentCount} 件 href=${currentHref || '（無し）'}`)
    if (currentCount !== 1) {
      // 2 件付くのは `serviceId` 単独で同定していたときの壊れ方そのもの
      // （同じ serviceId を持つ別 network の行にも印が付く。issue #291）
      ng.push(`⓪ 選択中の印が ${currentCount} 件ある（1 件でなければ複合キーでの同定が効いていない）`)
    }
    if (!currentHref.includes(`service=${SERVICE_ID_B}`)) {
      ng.push(
        `⓪ 選択されたチャンネルが要求（service=${SERVICE_ID_B}）と違う` +
          `（選択中リンクの href: ${currentHref || '（無し）'}）。` +
          '`resolveServiceId` は id を引けているので、env とフィクスチャの' +
          '食い違いではなく `pickInitialService`（web/src/lib/live.ts）の一致条件を疑う',
      )
    }

    const preview = page.getByRole('button', { name: /再生/ })
    if ((await preview.count()) === 0) {
      ng.push('⓪ 選択プレビューが見つからない')
      return
    }

    // **当たり判定の広さを見る。** `getByRole('button', { name: /再生/ })` は
    // 「role と名前を持つ要素」に解決するので、旧実装（面全体が div で、中央の
    // 小さい <button> だけが aria-label を持つ）でもここには小ボタンがヒットし、
    // 角クリックが失敗しても気付けない --- 実測: 旧実装 51x36 / 新実装
    // 768x432（Chromium、viewport 960x640）。閾値 600 はこの 2 値を十分に割る。
    const previewBox = await preview.boundingBox()
    if (previewBox === null) {
      ng.push('⓪ 選択プレビューの位置を取得できない')
      return
    }
    log(`  選択プレビューの当たり判定: ${previewBox.width}x${previewBox.height}`)
    if (previewBox.width < 600) {
      ng.push(
        `⓪ 選択プレビューの当たり判定が幅 ${previewBox.width}px しかない` +
          '（面全体ではなく中央の小さいボタンだけが aria-label を持っている疑い）',
      )
    }
    // **`page.mouse.click` ではなく `locator.click({ position })` を使う。**
    // `mouse.click` はスクロールも actionability 待ちもしないので、viewport
    // 960x640 でプレビューがフォールドの下に出ると、例外も出ないまま何にも
    // 当たらず偽陰性になる（実測）。`locator.click` はスクロールしてから押す。
    await preview.click({ position: { x: 4, y: 4 } })
    const fired = await waitUntil(() => countStreamRequests(streamPathOf(SERVICE_B)) === 1, 10_000)
    log(`  選択プレビューの角を押した後に中継の要求が 1 件出た: ${fired ? 'YES' : 'NO'}`)
    if (!fired) ng.push('⓪ 選択プレビューの角を押しても中継の要求が 1 件出ない')
  } finally {
    await browser.close()
  }
}

/** programWindowKey は site、service の全値、start/end の全値を保つ。重複パラメーターも別の要求として検出する。 */
function programWindowKey(site, services, starts, ends) {
  return JSON.stringify([site, services, starts, ends])
}

function programRequestKey(request) {
  if (request.method() !== 'GET') return null
  const url = new URL(request.url())
  const site = /^\/api\/sites\/([^/]*)\/programs$/.exec(url.pathname)?.[1]
  if (site === undefined) return null
  return programWindowKey(site, url.searchParams.getAll('service'), url.searchParams.getAll('start'), url.searchParams.getAll('end'))
}

/**
 * runIssue1022Acceptance fixes the visual and data contract for the live player.
 * It runs before any product changes are applied so that the same assertions can
 * be observed RED on the current page and GREEN after implementation.
 */
async function runIssue1022Acceptance() {
  // 「最初から」は録画の原本 TS を player で読む。player は MPEG-2 を H.264 にして MSE に渡すので、実 Chrome で測る。
  const browser = await launchBrowser('chromium', { channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] })
  try {
    const page = await browser.newPage({ viewport: { width: 1182, height: 942 } })
    const requestLog = []
    const programRequests = []
    let checkingFirstDocument = false
    page.on('request', (request) => {
      requestLog.push({ method: request.method(), url: request.url() })
      if (checkingFirstDocument && programRequestKey(request) !== null) {
        programRequests.push(request)
      }
    })

    // 実 TS の再生中も番組の時刻は固定し、タイマーは動かす。番組窓の要求は最初の
    // ページだけを数える。時刻を進めたときに現在時刻の窓へ追いつくことは、ユニットテストが検査する
    // （`pages/live-program-boundary.test.tsx`「他局に長時間番組が残っていても、遅延後の各局の放送中番組を一覧に出す」）。
    const now = Date.now()
    await page.clock.setFixedTime(new Date(now))
    log(`  #1022 基準時刻: node=${new Date(now).toISOString()} page=${await page.evaluate(() => new Date(Date.now()).toISOString())}`)
    const programAStart = now - 20 * 60_000
    const programEnd = now + 25 * 60_000
    const programFor = (serviceId, programId, name, recordingId) => ({
      programId,
      networkId: 1,
      serviceId,
      eventId: programId,
      ...(recordingId === undefined ? {} : { recordingId }),
      startAt: new Date(programAStart).toISOString(),
      endAt: new Date(programEnd).toISOString(),
      durationMs: 45 * 60_000,
      name,
      description: '',
      genres: [],
      isFree: true,
    })
    const servicesBySite = {
      default: [
        { id: 109001, networkId: 1, serviceId: 9001, name: '放送局 A', channelType: 'GR', channel: '1', remoteControlKeyId: 1, hasLogoData: false, hasPrograms: true },
        { id: 109002, networkId: 1, serviceId: 9002, name: '放送局 B', channelType: 'GR', channel: '2', remoteControlKeyId: 2, hasLogoData: false, hasPrograms: true },
      ],
      secondary: [
        { id: 109003, networkId: 1, serviceId: 9003, name: '放送局 C', channelType: 'GR', channel: '3', remoteControlKeyId: 3, hasLogoData: false, hasPrograms: true },
      ],
    }
    const nextProgram = {
      ...programFor(9001, 204, '次番組 A'),
      startAt: new Date(programEnd).toISOString(),
      endAt: new Date(programEnd + 30 * 60_000).toISOString(),
      durationMs: 30 * 60_000,
    }
    const programsBySite = {
      default: [
        programFor(9001, 201, '番組 A（予定）', 501),
        nextProgram,
        programFor(9002, 202, '番組 B（予定）'),
      ],
      secondary: [programFor(9003, 203, '番組 C（予定）')],
    }
    const recordingStartedAt = new Date(programAStart - 180_000).toISOString()

    await page.route('**/api/capabilities', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ live: true, cmDetect: false }) }),
    )
    await routeStreams(page)
    await page.route('**/api/sites', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(['default', 'secondary']) }),
    )
    await page.route('**/api/sites/*/services', (route) => {
      const site = new URL(route.request().url()).pathname.split('/')[3]
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(servicesBySite[site] ?? []) })
    })
    await page.route('**/api/sites/*/programs*', (route) => {
      const url = new URL(route.request().url())
      const site = url.pathname.split('/')[3]
      const requestedServices = url.searchParams.getAll('service').map(Number)
      const rows = programsBySite[site] ?? []
      const filtered = requestedServices.length === 0
        ? rows
        : rows.filter((program) => requestedServices.includes(program.networkId * 100_000 + program.serviceId))
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(filtered) })
    })
    await page.route('**/api/sites/*/tuners', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
    )
    await page.route('**/api/reservations/schedule', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
    )
    const isRecordingTs = (url, id) => new URL(url).pathname === recordingTsUrl(id)
    await page.route('**/api/recordings/501', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 501, site: 'default', startAt: new Date(programAStart).toISOString(),
          startedAt: recordingStartedAt, durationMs: 45 * 60_000, status: 'recording',
          media: recordingMedia(501, [], { playbackUrl: recordingTsUrl(501) }),
        }),
      }),
    )
    const recordingTs = readFileSync(ensureBroadcastTs(path.join(FIXTURE_DIR, 'recording.ts'), 30))
    await page.route('**/api/media/stores/media/recordings/*/ts/v1', (route) =>
      fulfillRange(route, recordingTs, 'video/MP2T'),
    )

    const minute = 60_000
    const currentStart = Math.floor(now / minute) * minute
    const selectedSide = 6 * 60 * minute
    const expectedWindows = new Map()
    const expectWindow = (site, services, start, end, required) => {
      const startAt = new Date(start).toISOString()
      const endAt = new Date(end).toISOString()
      const key = programWindowKey(site, services, [startAt], [endAt])
      expectedWindows.set(key, { required, description: `${site} service=[${services}] ${startAt}〜${endAt}` })
    }
    // 現在窓と番組の予定境界を先行取得する。予定がまだ不明な間だけ、
    // 現在窓の終了を使う先行取得が入りうる。応答順に依存しないよう任意とする。
    for (const [anchor, required] of [[currentStart, true], [programEnd, true], [currentStart + minute, false]]) {
      for (const site of Object.keys(servicesBySite)) {
        expectWindow(site, [], anchor, anchor + minute, required)
      }
      expectWindow('default', [String(servicesBySite.default[0].id)], anchor - selectedSide, anchor + selectedSide, required)
    }

    // ナビゲーションの前に、予定境界も含む必須窓の応答待ちを張る。
    const requiredResponses = [...expectedWindows].filter(([, window]) => window.required).map(([key]) =>
      page.waitForResponse((response) => response.ok() && programRequestKey(response.request()) === key, { timeout: 15_000 })
        .then(() => [key, true], () => [key, false]),
    )
    checkingFirstDocument = true
    await page.goto(`${BASE_URL}/live?site=default&service=109001`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('link', { name: /放送局 A/ }).waitFor({ timeout: 15000 })
    const respondedWindows = new Map(await Promise.all(requiredResponses))

    for (const [serviceId, name] of [[109001, '番組 A（予定）'], [109002, '番組 B（予定）'], [109003, '番組 C（予定）']]) {
      const row = page.locator(`nav[aria-label="チャンネル一覧"] a[href*="service=${serviceId}"]`)
      if (!(await row.getByText(name, { exact: false }).isVisible().catch(() => false))) ng.push(`#1022 service=${serviceId} のチャンネル行に予定番組名が無い`)
      if (!(await row.getByText(/残り\s*25\s*分/).isVisible().catch(() => false))) ng.push(`#1022 service=${serviceId} のチャンネル行に文字の残り時間が無い`)
    }
    const recordedRow = page.locator('nav[aria-label="チャンネル一覧"] a[href*="service=109001"]')
    if (!(await recordedRow.getByText('● 録画中', { exact: true }).isVisible().catch(() => false))) ng.push('#1022 録画中番組のチャンネル行に録画中マークが無い')
    const channelProgress = await page.locator('nav[aria-label="チャンネル一覧"] progress, nav[aria-label="チャンネル一覧"] [role="progressbar"], nav[aria-label="チャンネル一覧"] [data-testid*="progress"]').count()
    if (channelProgress > 0) ng.push('#1022 チャンネル行に禁止された進み具合のバーがある')

    await clickPlay(page)
    const video = page.locator('video')
    await video.waitFor({ timeout: 15000 })
    const hasNativeControls = await video.evaluate((element) => element.controls)
    if (hasNativeControls) ng.push('#1022 ライブ video に native controls が残っている')
    const timeline = page.getByTestId('live-program-timeline')
    if ((await timeline.count()) !== 1) {
      ng.push(`#1022 live program timeline が操作バーに 1 本ない (${await timeline.count()})`)
    } else {
      if ((await timeline.getAttribute('role')) !== 'slider') ng.push('#1022 番組の軸がアクセシブルな slider ではない')
      if (!(await timeline.evaluate((element) => Boolean(element.closest('[data-testid="player-controls"]'))))) {
        ng.push('#1022 番組の軸がプレイヤー操作バーの中にない')
      }
    }
    // 見た目で判定する（testid や要素の種類に依らない）。プレイヤーの外で、細く（高さ 6px 以下）幅があり
    // （40px 以上）塗られている要素は「進み具合の線」。溝 + 割合幅の塗りでも、塗りだけの 1 本の線でも拾う。
    // 子の形（割合幅の塗りを持つか）は条件にしない --- それだと子の無い 1 本の線を見逃す。
    // 除外は `<hr>` / 罫線だけの区切り（border で描き背景を塗らない）で、それらは背景を見ないので自然に外れる。
    const externalProgressCount = () => page.evaluate(() => {
      const painted = (element) => {
        const style = getComputedStyle(element)
        return style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage !== 'none'
      }
      const semantic = document.querySelectorAll('main progress, main [role="progressbar"]').length
      const lines = [...document.querySelectorAll('main *')].filter((element) => {
        if (element.closest('[data-testid="recording-player-frame"]')) return false
        const box = element.getBoundingClientRect()
        return box.height > 0 && box.height <= 6 && box.width >= 40 && painted(element)
      })
      // 溝と塗りの組は 1 本の線として数える（入れ子の線は外側だけ）。
      const visual = lines.filter((element) => !lines.some((other) => other !== element && other.contains(element))).length
      return semantic + visual
    })
    const outsideTimeline = await externalProgressCount()
    if (outsideTimeline > 0) ng.push(`#1022 プレイヤー外に番組の進み具合の線（見た目で判定）がある (${outsideTimeline})`)
    // 変異 1: チャンネル行に普通の進み具合バー（細い灰色の溝 + 半分の塗り）を差し込む。
    // 変異 2: チャンネル行に子の無い 1 本の線（割合幅の塗りだけ）を差し込む。
    for (const [name, html] of [
      ['溝 + 塗り', '<span style="display:block;height:4px;width:96px;background:rgb(150,150,150)"><span style="display:block;height:100%;width:50%;background:rgb(20,20,20)"></span></span>'],
      ['1 本の線', '<span class="block h-0.5 bg-tally" style="width:45%"></span>'],
    ]) {
      await page.evaluate((markup) => {
        const holder = document.createElement('span')
        holder.style.cssText = 'display:block;width:200px'
        holder.innerHTML = markup
        document.querySelector('nav[aria-label="チャンネル一覧"] a span.min-w-0')?.append(holder)
        window.__issue1022ExternalProgressMutation = holder
      }, html)
      const count = await externalProgressCount()
      if (count !== 1) ng.push(`#1022 チャンネル行の進み具合の線（${name}）を E2E 判定が検出しない (${count})`)
      await page.evaluate(() => window.__issue1022ExternalProgressMutation?.remove())
    }
    const liveEdgeMark = page.getByTestId('live-program-live-edge')
    if (await liveEdgeMark.count() !== 1 || !(await liveEdgeMark.isVisible().catch(() => false))) {
      ng.push('#1022 番組の時間軸にライブ位置の赤い印が無い')
    } else if (!(await liveEdgeMark.getAttribute('class')).includes('border-red-500')) {
      ng.push('#1022 番組のライブ位置マークが赤色ではない')
    }
    // 目盛り: 始点・終点は経過時間 + 壁時計、赤い印の下は経過時刻だけ（#1015 の決定）。
    const startText = (await page.getByTestId('live-program-start-label').textContent().catch(() => '')) ?? ''
    if (!/^0:00（\d{2}:\d{2} 開始）$/.test(startText)) ng.push(`#1022 軸の始点ラベルが「0:00（hh:mm 開始）」でない (${startText})`)
    const endText = (await page.getByTestId('live-program-end-label').textContent().catch(() => '')) ?? ''
    if (!/^45:00（\d{2}:\d{2} 終了）$/.test(endText)) ng.push(`#1022 軸の終点ラベルが「45:00（hh:mm 終了）」でない (${endText})`)
    const liveTimeText = (await page.getByTestId('live-program-live-time').textContent().catch(() => '')) ?? ''
    if (!/^\d+:\d{2}$/.test(liveTimeText)) ng.push(`#1022 赤い印の下が経過時刻だけでない (${liveTimeText})`)
    const markBox = await liveEdgeMark.boundingBox()
    const liveTimeBox = await page.getByTestId('live-program-live-time').boundingBox()
    if (!markBox || !liveTimeBox || Math.abs(markBox.x + markBox.width / 2 - (liveTimeBox.x + liveTimeBox.width / 2)) > 8) {
      ng.push(`#1022 経過時刻が赤い印の真下にない (${JSON.stringify({ markBox, liveTimeBox })})`)
    }
    // ホバーの吹き出しは録画の再生と同じ作り（タイルの偽画像を出さない）。
    const hoverBox = await timeline.boundingBox()
    if (hoverBox) {
      await page.mouse.move(hoverBox.x + hoverBox.width * 0.25, hoverBox.y + hoverBox.height / 2)
      const hoverLabel = page.getByTestId('live-seek-preview-label')
      if (!(await hoverLabel.isVisible().catch(() => false)) || !/ここから見る（録画中）/.test((await hoverLabel.textContent()) ?? '')) {
        ng.push('#1022 録画済みの位置へのホバーで「ここから見る（録画中）」の吹き出しが出ない')
      }
      if (await page.getByTestId('seek-tile-preview').count() > 0) ng.push('#1022 ライブのホバーにタイルの偽画像が出る')
      await page.mouse.move(5, 5)
    }
    if (!(await page.getByTestId('live-next-program').getByText('次番組 A').isVisible().catch(() => false))) ng.push('#1022 選択局の次番組情報が見えない')

    const captureDir = ISSUE_1022_CAPTURE_DIR ? path.resolve(ISSUE_1022_CAPTURE_DIR) : null
    if (captureDir) {
      mkdirSync(captureDir, { recursive: true })
      await page.getByTestId('recording-player-frame').hover()
      await page.getByRole('button', { name: 'ライブ設定' }).click()
      await page.screenshot({ path: path.join(captureDir, 'live-1022-desktop.png'), fullPage: true })
      await page.keyboard.press('Escape')
    }
    await page.setViewportSize({ width: 362, height: 1299 })
    await page.getByTestId('recording-player-frame').hover()
    const phoneTimelineBox = await page.getByTestId('live-program-timeline-track').boundingBox()
    const phoneControlsRowBox = await page.getByTestId('player-controls-row').boundingBox()
    if (!phoneTimelineBox || !phoneControlsRowBox || phoneTimelineBox.y >= phoneControlsRowBox.y) {
      ng.push('#1022 スマホの番組時間軸を操作列より上に表示しない')
    }
    if (captureDir) {
      await page.screenshot({ path: path.join(captureDir, 'live-1022-phone.png'), fullPage: true })
    }
    await page.setViewportSize({ width: 1182, height: 942 })

    if (await page.getByRole('button', { name: '最初から' }).count() === 0) {
      ng.push('#1022 再生できる録画のある放送中番組に最初からボタンが無い')
    } else {
      const routeBefore = new URL(page.url()).pathname
      await video.evaluate((element) => { window.__issue1022Video = element })
      const recordingMasterWaiter = page.waitForRequest((request) =>
        isRecordingTs(request.url(), 501),
      { timeout: 10000 }).catch(() => null)
      const liveOpened = await waitUntil(() => openStreamOf(fixedStreamPath('9001')) !== undefined, 15_000)
      if (!liveOpened) ng.push('#1022 前提: 9001 の中継が開いていない（最初からの判定が成立していない）')
      await page.getByRole('button', { name: '最初から' }).click()
      const recordingMaster = await recordingMasterWaiter
      if (!recordingMaster) ng.push('#1022 最初からで Recording.media.playbackUrl を要求しない')
      const closedOnStartOver = await waitUntil(() => openStreamOf(fixedStreamPath('9001')) === undefined, 5_000)
      if (!closedOnStartOver) ng.push('#1022 最初からを押すと 5 秒以内に 9001 の中継の要求が閉じない')
      if (new URL(page.url()).pathname !== routeBefore || routeBefore !== '/live') ng.push('#1022 最初からが /live ページ内の切替ではない')
      await page.getByTestId('live-recording-source-label').waitFor({ timeout: 10000 }).catch(() => {
        ng.push('#1022 最初からで「録画から再生中」の表示へ切り替わらない')
      })
      // ライブへ戻る操作は軸の先端の印 1 つだけ。別のボタンは置かない。
      const returnLive = page.getByTestId('live-recording-live-edge')
      if (await returnLive.count() === 0) {
        ng.push('#1022 録画の軸にライブへ戻る印が無い')
      } else {
        if ((await returnLive.getAttribute('aria-label')) !== 'ライブへ戻る' || !/^ライブ .*押すとライブへ戻る/.test((await returnLive.getAttribute('title')) ?? '')) {
          ng.push(`#1022 録画の軸の印の名前が「ライブへ戻る」でない (${await returnLive.getAttribute('aria-label')} / ${await returnLive.getAttribute('title')})`)
        }
        if (await page.getByRole('button', { name: 'ライブへ戻る' }).count() !== 1) {
          ng.push('#1022 「ライブへ戻る」が軸の印のほかにもある')
        }
        // 「ライブ」の印は「録画から再生中」に替わる。
        const controls = page.getByTestId('player-controls')
        if (await controls.getByText('● ライブ', { exact: true }).count() > 0) ng.push('#1022 録画の再生中に「ライブ」の印が残る')
        // 軸は番組基準。録画が始まる前（左 3%）と先端より後ろ（右 97%）は「まだ録画されていません」。
        const recordedAxis = page.getByTestId('live-recording-timeline-track')
        const axisBox = await recordedAxis.boundingBox()
        if (!axisBox) ng.push('#1022 録画の番組基準の軸が取得できない')
        else {
          await page.mouse.move(axisBox.x + axisBox.width * 0.97, axisBox.y + axisBox.height / 2)
          const unrecorded = await page.getByTestId('live-recording-hover-label').textContent({ timeout: 3000 }).catch(() => null)
          if (!unrecorded?.includes('まだ録画されていません')) ng.push(`#1022 先端より後ろにホバーしても「まだ録画されていません」が出ない (${unrecorded})`)
        }
        const streamBeforeReturn = countStreamRequests(fixedStreamPath('9001'))
        await returnLive.click()
        const reopenedOnReturn = await waitUntil(() => countStreamRequests(fixedStreamPath('9001')) > streamBeforeReturn, 10_000)
        if (!reopenedOnReturn) ng.push('#1022 録画の軸の印から 9001 の中継の要求が新しく開かない（ライブへ戻っていない）')
        if (!(await page.getByTestId('live-source-label').isVisible().catch(() => false))) {
          ng.push('#1022 録画からライブ再生へ戻っても UI がライブ表示にならない')
        }
        if (await page.getByTestId('player-controls').getByText('録画から再生中').count() > 0) ng.push('#1022 ライブへ戻った後も「録画から再生中」が残る')

        // ライブ軸の過去位置（25%）を押すと録画の playbackUrl を要求する。
        const timelineBox = await timeline.boundingBox()
        if (!timelineBox) ng.push('#1022 再生位置指定用のライブ軸が取得できない')
        else {
          const pickedMasterWaiter = page.waitForRequest((request) =>
            isRecordingTs(request.url(), 501),
          { timeout: 10000 }).catch(() => null)
          await timeline.click({ position: { x: timelineBox.width * 0.25, y: timelineBox.height / 2 } })
          if (!(await pickedMasterWaiter)) ng.push('#1022 番組軸の過去位置から録画の playbackUrl を要求しない')
        }
      }
    }

    // 再生や「最初から」の検証中に遅れて出た要求まで数えてから、
    // 次の文書へ進む。固定時計・同じ局の間は同じ窓を要求し直さない。
    checkingFirstDocument = false
    log(`  #1022 observed program requests: ${JSON.stringify(programRequests.map((request) => ({ method: request.method(), url: request.url() })))}`)
    const seenWindows = new Set()
    for (const request of programRequests) {
      const key = programRequestKey(request)
      if (!expectedWindows.has(key)) ng.push(`#1022 予期しない番組窓を要求した (${request.url()})`)
      else if (seenWindows.has(key)) ng.push(`#1022 同じ番組窓を複数回要求した (${expectedWindows.get(key).description})`)
      seenWindows.add(key)
    }
    for (const [key, window] of expectedWindows) {
      if (!window.required) continue
      if (!seenWindows.has(key)) ng.push(`#1022 必須の番組窓を要求しない (${window.description})`)
      else if (!respondedWindows.get(key)) ng.push(`#1022 必須の番組窓の応答が返らない (${window.description})`)
    }

    // A programme without a recording still has its scheduled live axis, but
    // there is no start-over action and no recorded range that can be selected.
    await page.goto(`${BASE_URL}/live?site=default&service=109002`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('link', { name: /放送局 B/ }).waitFor({ timeout: 15000 })
    await clickPlay(page)
    const noRecordingTimeline = page.getByTestId('live-program-timeline')
    await noRecordingTimeline.waitFor({ timeout: 10000 }).catch(() => null)
    if (await page.getByRole('button', { name: '最初から' }).count() > 0) ng.push('#1022 録画のない番組に最初からボタンが出る')
    if (await noRecordingTimeline.count() === 0) {
      ng.push('#1022 録画のない番組の時間軸が見つからない')
    } else if ((await noRecordingTimeline.getAttribute('aria-disabled')) !== 'true' || (await noRecordingTimeline.getAttribute('tabindex')) !== '-1') {
      ng.push('#1022 録画のない番組の時間軸を無効化しない')
    } else {
      const before = await noRecordingTimeline.getAttribute('aria-valuenow')
      const recordingRequestsBefore = requestLog.filter((request) => isRecordingTs(request.url, 502)).length
      const box = await noRecordingTimeline.boundingBox()
      if (box) await noRecordingTimeline.click({ position: { x: box.width * 0.5, y: box.height / 2 }, force: true })
      const after = await noRecordingTimeline.getAttribute('aria-valuenow')
      if (Math.abs(Number(after) - Number(before)) > 2) ng.push('#1022 録画のない番組で無効時間軸のクリックが選択位置を変える')
      if (requestLog.filter((request) => isRecordingTs(request.url, 502)).length !== recordingRequestsBefore) {
        ng.push('#1022 録画のない番組の時間軸クリックで録画を要求する')
      }
      if (await page.getByTestId('live-seek-preview-label').count() > 0) ng.push('#1022 録画のない番組で選択可能な録画位置プレビューを表示する')
    }

    // A late recording starts five minutes into the scheduled programme. Earlier
    // timeline points must stay unavailable; a recorded point must use the API playbackUrl.
    programsBySite.default = [
      programFor(9001, 201, '番組 A（予定）', 501),
      programFor(9002, 202, '番組 B（予定）', 502),
    ]
    await page.route('**/api/recordings/502', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 502, site: 'default', startAt: new Date(programAStart).toISOString(),
          startedAt: new Date(programAStart + 5 * 60_000).toISOString(),
          durationMs: 45 * 60_000, status: 'recording',
          media: recordingMedia(502, [], { playbackUrl: recordingTsUrl(502) }),
        }),
      }),
    )
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('link', { name: /放送局 B/ }).waitFor({ timeout: 15000 })
    const lateRecordingLoaded = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/recordings/502' && response.ok(),
    { timeout: 10000 }).catch(() => null)
    await clickPlay(page)
    if (!(await lateRecordingLoaded)) ng.push('#1022 遅れて始まった録画の記録情報を要求しない')
    const lateTimeline = page.getByTestId('live-program-timeline')
    const lateTimelineVisible = await lateTimeline.waitFor({ timeout: 10000 }).then(() => true).catch(() => false)
    if (!lateTimelineVisible) ng.push('#1022 遅れて始まった録画の時間軸が見つからない')
    const lateMark = page.getByTestId('live-recording-start')
    if ((await lateMark.count()) !== 1) ng.push('#1022 遅れて始まった録画の開始位置を番組軸に示さない')
    else {
      const markStyle = await lateMark.getAttribute('style') ?? ''
      const markLeft = Number(/left:\s*([\d.]+)%/.exec(markStyle)?.[1])
      if (!(markLeft > 10 && markLeft < 12)) ng.push(`#1022 録画開始マークが番組開始から約5分の位置でない (${markStyle})`)
    }
    const lateStartOver = page.getByRole('button', { name: '最初から' })
    if (!(await lateStartOver.isVisible().catch(() => false))) ng.push('#1022 遅れて始まった録画に最初からの開始操作が無い')
    else {
      const lateMasterWaiter = page.waitForRequest((request) =>
        isRecordingTs(request.url(), 502),
      { timeout: 10000 }).catch(() => null)
      await lateStartOver.click()
      if (!(await lateMasterWaiter)) ng.push('#1022 遅れて始まった録画の最初からが playbackUrl を要求しない')
      if (!(await page.getByTestId('live-recording-source-label').isVisible().catch(() => false))) {
        ng.push('#1022 遅れて始まった録画の最初からで録画の再生に切り替わらない')
      }
      // 録画の再生中は番組基準の録画軸になり、ライブ軸は無い。軸の印でライブへ戻ると下の検証が続く。
      const liveAfterLateStartWaiter = page.waitForRequest((request) =>
        request.url().includes('/networks/1/services/9002/live/stream'),
      { timeout: 10000 }).catch(() => null)
      const lateEdge = page.getByTestId('live-recording-live-edge')
      if (await lateEdge.count() === 0) ng.push('#1022 遅い録画の録画軸にライブへ戻る印が無い')
      else {
        await lateEdge.click()
        if (!(await liveAfterLateStartWaiter)) ng.push('#1022 遅い録画の開始後にライブへ戻らない')
      }
    }
    const lateBox = lateTimelineVisible ? await lateTimeline.boundingBox() : null
    if (lateBox) {
      const recordingRequestsBefore = requestLog.filter((request) => isRecordingTs(request.url, 502)).length
      const selectedPositionBefore = await lateTimeline.getAttribute('aria-valuenow')
      await lateTimeline.click({ position: { x: lateBox.width * 0.03, y: lateBox.height / 2 } })
      await page.getByTestId('live-source-label').waitFor({ timeout: 3000 }).catch(() => null)
      const recordingRequestsAfterMissingPart = requestLog.filter((request) => isRecordingTs(request.url, 502)).length
      if (recordingRequestsAfterMissingPart !== recordingRequestsBefore) ng.push('#1022 録画開始前の未録画部分を選択できる')
      const selectedPositionAfter = await lateTimeline.getAttribute('aria-valuenow')
      if (Math.abs(Number(selectedPositionAfter) - Number(selectedPositionBefore)) > 2) ng.push('#1022 録画開始前の未録画位置へ時間軸の選択値を動かせる')

      const lateMasterWaiter = page.waitForRequest((request) =>
        isRecordingTs(request.url(), 502),
      { timeout: 10000 }).catch(() => null)
      await lateTimeline.click({ position: { x: lateBox.width * 0.20, y: lateBox.height / 2 } })
      if (!(await lateMasterWaiter)) ng.push('#1022 遅れて始まった録画の記録済み位置から録画を要求しない')
    }

    // EPG is a schedule, not a live signal. Keep its planned end marked while
    // the local clock's live edge continues beyond the scheduled duration.
    await page.goto(`${BASE_URL}/live?site=default&service=109001`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('link', { name: /放送局 A/ }).waitFor({ timeout: 15000 })
    await clickPlay(page)
    const overrunFrame = page.getByTestId('recording-player-frame')
    if (await overrunFrame.count() > 0) await overrunFrame.hover()
    await page.evaluate((overrunAt) => {
      Date.now = () => overrunAt
    }, programEnd + 3 * 60_000)
    await page.getByTestId('live-schedule-overrun').waitFor({ timeout: 5000 }).catch(() => null)
    const overrunTimeline = page.getByTestId('live-program-timeline')
    if (!(await page.getByTestId('live-schedule-overrun').isVisible().catch(() => false))) {
      ng.push('#1022 予定終了後に現在スケジュールと超過表示を維持しない')
    }
    if (await overrunTimeline.count() === 0) {
      ng.push('#1022 予定終了後のライブ時間軸が見つからない')
    } else {
      const overrunNow = Number(await overrunTimeline.getAttribute('aria-valuenow'))
      const overrunMax = Number(await overrunTimeline.getAttribute('aria-valuemax'))
      if (Math.abs(overrunNow - 2880) > 2 || Math.abs(overrunMax - 2880) > 2) {
        ng.push(`#1022 予定終端を超えたライブ位置を軸に反映しない (now=${overrunNow}, max=${overrunMax})`)
      }
    }
    const plannedEndMark = page.getByTestId('live-program-planned-end')
    if ((await plannedEndMark.count()) !== 1) ng.push('#1022 予定終端超過中も予定終端の印を残さない')
    else {
      const planStyle = await plannedEndMark.getAttribute('style') ?? ''
      const planLeft = Number(/left:\s*([\d.]+)%/.exec(planStyle)?.[1])
      if (!(planLeft > 90 && planLeft < 100)) ng.push(`#1022 予定終端印を実ライブ先端より前に残さない (${planStyle})`)
    }
    if (!(await page.getByRole('button', { name: '最初から' }).isVisible().catch(() => false))) {
      ng.push('#1022 予定終了後も録画中なら最初から操作を維持しない')
    }

    // With no EPG programme, a live source must not fall back to a generic
    // media seek bar whose range is not an observed broadcast timeline.
    programsBySite.default = []
    await page.goto(`${BASE_URL}/live?site=default&service=109002`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('link', { name: /放送局 B/ }).waitFor({ timeout: 15000 })
    await clickPlay(page)
    if (!(await page.getByTestId('live-source-label').isVisible().catch(() => false))) {
      ng.push('#1022 EPG が無くても live playback source の表示を維持しない')
    }
    if (await page.getByTestId('live-program-timeline').count() !== 0) ng.push('#1022 EPG が無いライブに番組時間軸を表示する')
    if (await page.getByTestId('seek-scrub').count() !== 0) {
      ng.push('#1022 EPG が無いライブに無意味な通常シークバーを表示する')
    }

    log(`  #1022 Chrome: native=${hasNativeControls} timeline=${await timeline.count()} progressOutside=${outsideTimeline}`)
    await page.close()
  } finally {
    await browser.close()
  }
}
/**
 * runIssue1022FrameChecks は実再生（ffmpeg のフィクスチャ）で、ライブが main の共有フック
 * （usePlayerFrame）に乗っていることを見る。jsdom ではバーの自動非表示も実タッチも測れない。
 *   a) マウスで「一時停止 → 再生」を押してポインタを外すと、4.5 秒後にバーが隠れる
 *   b) タッチで映像を 2 回タップしても、ライブが一時停止しない
 */
async function runIssue1022FrameChecks(engine = 'chromium') {
  // H.264/AAC の実再生は Playwright 同梱の Chromium では出来ない（下の chromeBrowser と同じ理由）。
  const browser = engine === 'chromium' ? await launchBrowser('chromium', { channel: 'chrome' }) : await launchBrowser(engine)
  try {
    const now = Date.now()
    const program = {
      programId: 301, networkId: 1, serviceId: 9001, eventId: 301,
      startAt: new Date(now - 20 * 60_000).toISOString(), endAt: new Date(now + 25 * 60_000).toISOString(),
      durationMs: 45 * 60_000, name: '番組 A（予定）', description: '', genres: [], isFree: true,
    }
    const service = { id: 109001, networkId: 1, serviceId: 9001, name: '放送局 A', channelType: 'GR', channel: '1', remoteControlKeyId: 1, hasLogoData: false, hasPrograms: true }
    const json = (body) => (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    const open = async (contextOptions) => {
      const context = await browser.newContext(contextOptions)
      const page = await context.newPage()
      await page.route('**/api/capabilities', json({ live: true, cmDetect: false }))
      await page.route('**/api/sites', json(['default']))
      await page.route('**/api/sites/*/services', json([service]))
      await page.route('**/api/sites/*/programs*', json([program]))
      await page.route('**/api/sites/*/tuners', json([]))
      await page.route('**/api/reservations/schedule', json([]))
      await routeStreams(page)
      await page.goto(`${BASE_URL}/live?site=default&service=109001`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: /再生/ }).first().click()
      await page.locator('video').waitFor({ timeout: 15000 })
      // 初回のマウントでは自動再生しない（同意の分離。live-player.tsx）ので、バーの ▶ で始める。
      await page.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2, undefined, { timeout: 20000 })
      await page.getByTestId('player-controls').getByRole('button', { name: '再生', exact: true }).click()
      await page.waitForFunction(() => document.querySelector('video')?.paused === false, undefined, { timeout: 10000 })
      return { context, page }
    }
    const sample = (page) => page.evaluate(() => ({
      paused: document.querySelector('video')?.paused ?? null,
      opacity: getComputedStyle(document.querySelector('[data-testid="player-controls"]')).opacity,
    }))

    const desktop = await open({ viewport: { width: 1280, height: 900 }, locale: 'ja-JP' }).catch((err) => {
      ng.push(`#1022 フレーム a) 実再生を始められない: ${err.message}`)
      return null
    })
    if (desktop) {
      const { page, context } = desktop
      const frameBox = await page.getByTestId('recording-player-frame').boundingBox()
      await page.mouse.move(frameBox.x + frameBox.width / 2, frameBox.y + frameBox.height / 2)
      await page.waitForTimeout(300)
      const controls = page.getByTestId('player-controls')
      await controls.getByRole('button', { name: '一時停止', exact: true }).click()
      await controls.getByRole('button', { name: '再生', exact: true }).click()
      await controls.getByRole('button', { name: 'ライブ設定' }).click()
      await controls.getByRole('button', { name: 'ライブ設定' }).click()
      await page.mouse.move(5, 5)
      await page.waitForTimeout(4500)
      const idle = await sample(page)
      log(`  #1022 frame a) マウス操作後 4.5 秒: ${JSON.stringify(idle)}`)
      if (idle.opacity !== '0') ng.push(`#1022 マウスで再生・歯車を押してポインタを外しても 4.5 秒後にバーが隠れない (${JSON.stringify(idle)})`)
      await context.close()
    }

    const phone = await open({ viewport: { width: 400, height: 860 }, hasTouch: true, isMobile: engine !== 'firefox', locale: 'ja-JP' }).catch((err) => {
      ng.push(`#1022 フレーム b) スマホで実再生を始められない: ${err.message}`)
      return null
    })
    if (phone) {
      const { page, context } = phone
      const box = await page.getByTestId('recording-player-frame').boundingBox()
      await page.waitForTimeout(3800)
      await page.touchscreen.tap(box.x + 30, box.y + 30)
      await page.waitForTimeout(250)
      await page.touchscreen.tap(box.x + 30, box.y + 30)
      await page.waitForTimeout(400)
      const afterTaps = await sample(page)
      log(`  #1022 frame b) スマホで映像を 2 回タップ: ${JSON.stringify(afterTaps)}`)
      if (afterTaps.paused !== false) ng.push(`#1022 スマホで映像を 2 回タップするとライブが一時停止する (${JSON.stringify(afterTaps)})`)
      await context.close()
    }
  } finally {
    await browser.close()
  }
}
/** openLive は選択画面から「再生」を押し、映像が動く状態まで進める。 */
async function openLive(page, serviceId) {
  await page.goto(`${BASE_URL}/live?service=${serviceId}`, { waitUntil: 'networkidle' })
  await clickPlay(page)
  // 選択の「再生」は中継の要求とプレイヤーを作るだけで、映像は止まったまま始まる（現仕様。
  // 利用者はプレイヤーの「再生」を押す。報告事項）。
  await page.locator('video').waitFor({ state: 'attached', timeout: 15_000 })
  await page.locator('button[aria-label="再生"]').click()
}

async function runChromiumChecks(browser) {
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
  await routeCapabilities(page)
  await routeStreams(page)

  // --- A 再生と先読み ---
  log('\n=== A 再生と先読み ===')
  relay.mode = 'live'
  await openLive(page, SERVICE_ID_A)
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
  const b1RequestStart = relay.requests.length
  await openLive(page, SERVICE_ID_A)
  // 中継は全体を一度に配る。失敗表示は再生が合成 TS の末尾（約 60 秒）まで進んでから出るので待ち時間を長くとる
  const waitStarted = performance.now()
  const waitError = await page.getByText(TITLE_OTHER).waitFor({ timeout: 90_000 }).then(() => null, (err) => err)
  if (waitError !== null) {
    ng.push('B1 中継の応答が終わっても（completed）エラー表示が出ない')
    const waitedMs = Math.round(performance.now() - waitStarted)
    const requests = relay.requests.slice(b1RequestStart).filter((r) => r.path === streamPathOf(SERVICE_A))
    const relayAtFailure = {
      started: requests.length,
      closed: requests.filter((r) => r.closed).length,
      flushed: requests.filter((r) => r.flushed).length,
    }
    // 判定は変更しない。画面の取得も応答しない場合に備え、診断の待ちを別に制限する。
    const videoAtFailure = await Promise.race([
      page.evaluate(() => {
        const video = document.querySelector('video')
        if (!video) return { state: 'missing' }
        return {
          state: 'present',
          currentTime: video.currentTime,
          duration: Number.isFinite(video.duration) ? video.duration : String(video.duration),
          paused: video.paused,
          readyState: video.readyState,
          ended: video.ended,
          networkState: video.networkState,
          errorCode: video.error?.code ?? null,
        }
      }).catch((err) => ({ state: 'unavailable', reason: err.name })),
      sleep(1_000).then(() => ({ state: 'unavailable', reason: 'snapshot-timeout' })),
    ])
    log(`  B1 診断: ${JSON.stringify({
      waitError: waitError.name,
      waitedMs,
      snapshotByMs: Math.round(performance.now() - waitStarted),
      relay: relayAtFailure,
      video: videoAtFailure,
    })}`)
  } else if (!(await page.getByRole('button', { name: '再読み込み' }).isVisible())) {
    ng.push('B1 エラー表示に「再読み込み」が無い')
  }

  // --- B2 応答が途中で切れる（error） ---
  log('\n=== B2 中継の応答が途中で切れる（error） ===')
  relay.mode = 'cut'
  await openLive(page, SERVICE_ID_A)
  const cutWithError = await page.getByText(TITLE_OTHER).waitFor({ timeout: 40_000 }).then(() => true, () => false)
  if (!cutWithError) {
    ng.push('B2 応答が途中で切れてもエラー表示が出ない')
    // 診断: 画面の状態と中継の要求（失敗の形を報告に書くため）
    log(`  B2 診断: 中継の要求 ${relay.requests.length} 件（A の要求 ${countStreamRequests(streamPathOf(SERVICE_A))} 件）`)
    log(`  B2 診断: 画面 ${(await page.locator('body').innerText()).split('\n').filter((l) => /ライブ|エラー|再生|先読み|再読み込み/.test(l)).slice(0, 12).join(' | ')}`)
  }
  // 再読み込みの後は自動では再生しない（旧設計どおり。利用者が再生を押す）
  if (cutWithError) {
    relay.mode = 'live'
    const reloadButton = page.getByRole('button', { name: '再読み込み' })
    await reloadButton.click({ timeout: 5_000 }).catch(() => ng.push('B2 エラー表示に「再読み込み」が無い'))
    await page.locator('button[aria-label="再生"]').click({ timeout: 5_000 }).catch(() => ng.push('B2 再読み込み後にプレイヤーの「再生」が無い'))
    const resumedAfterCut = await page.waitForFunction(
      () => {
        const video = document.querySelector('video')
        return video !== null && video.currentTime > 1 && !video.paused
      },
      undefined,
      { timeout: 20_000 },
    ).then(() => true, () => false)
    if (!resumedAfterCut) ng.push('B2 再読み込みの後に再生を押しても再生が進まない')
  }

  // --- C 503 は容量のエラーと本文。再読み込みで中継を取り直す ---
  log('\n=== C 中継が 503 ===')
  relay.mode = 'status503'
  await openLive(page, SERVICE_ID_A)
  const capacity = await page.getByText(TITLE_CAPACITY).waitFor({ timeout: 20_000 }).then(() => true, () => false)
  if (!capacity) ng.push('C 503 で容量のエラーが出ない')
  if (capacity && !(await page.getByText('チューナーが空いていません').isVisible())) {
    ng.push('C 503 の本文が画面に出ない')
  }
  relay.mode = 'live'
  const before503Reload = countStreamRequests(streamPathOf(SERVICE_A))
  await page.getByRole('button', { name: '再読み込み' }).click()
  const refetched = await waitUntil(() => countStreamRequests(streamPathOf(SERVICE_A)) > before503Reload, 15_000)
  if (!refetched) ng.push('C 503 の後に「再読み込み」しても中継を取り直さない')
  const clearedCapacity = await page.getByText(TITLE_CAPACITY).waitFor({ state: 'detached', timeout: 15_000 }).then(() => true, () => false)
  if (!clearedCapacity) ng.push('C 再読み込みで 200 が返っても容量のエラーが消えない')

  // --- D チャンネル切り替え。旧チャンネルの中継を閉じ、新チャンネルは「再生」を押してから開く ---
  log('\n=== D チャンネル切り替え ===')
  relay.mode = 'live'
  await openLive(page, SERVICE_ID_A)
  const openedA = await waitUntil(() => openStreamOf(streamPathOf(SERVICE_A)) !== undefined, 15_000)
  if (!openedA) ng.push('D 旧チャンネルの中継が開かれない（前提が崩れている）')
  const bBeforeSwitch = countStreamRequests(streamPathOf(SERVICE_B))
  await page.locator(`a[href*="service=${SERVICE_ID_B}"]`).first().click()
  const closedA = await waitUntil(() => openStreamOf(streamPathOf(SERVICE_A)) === undefined, 5_000)
  if (!closedA) ng.push('D チャンネルを切り替えても、旧チャンネルの中継の要求が閉じられない')
  // ⓪' の判定（旧 ⓪'）をここで見る: 切り替えの直後に数えると、再レンダーが済む前に数えて
  // 合格になる。「再生」が出るのを待ってから、再生を押す前の B への新しい要求を数える
  // 切り替えただけで B の要求を出す実装では「再生」が出ないので、B の要求が出た時点でも待ちを終える（下の判定で落とす）
  await Promise.race([
    page.getByRole('button', { name: /再生/ }).waitFor({ timeout: 10_000 }),
    waitUntil(() => countStreamRequests(streamPathOf(SERVICE_B)) > bBeforeSwitch, 10_000),
  ]).catch(() => {})
  const bNewBeforePlay = countStreamRequests(streamPathOf(SERVICE_B)) - bBeforeSwitch
  log(`  切り替えて「再生」を押す前の B への中継の要求（新規）: ${bNewBeforePlay}`)
  if (bNewBeforePlay !== 0) {
    ng.push(`D 切り替えただけ（再生は押さない）で B への中継の要求が ${bNewBeforePlay} 件出た`)
  }
  await page.getByRole('button', { name: /再生/ }).click()
  const openedB = await waitUntil(() => openStreamOf(streamPathOf(SERVICE_B)) !== undefined, 15_000)
  if (!openedB) ng.push('D 新しいチャンネルの中継が開かれない')

  // --- E クライアント側の遷移で中継を閉じる ---
  log('\n=== E 遷移 ===')
  relay.mode = 'live'
  await openLive(page, SERVICE_ID_A)
  await waitUntil(() => openStreamOf(streamPathOf(SERVICE_A)) !== undefined, 15_000)
  await page.locator('a[href="/programs"]').first().click()
  const closedOnNav = await waitUntil(() => openStreamOf(streamPathOf(SERVICE_A)) === undefined, 5_000)
  if (!closedOnNav) ng.push('E 番組表へ遷移しても、視聴中の中継の要求が閉じられない')

  await page.close()
}

// --- 実行 ---
try {
  log('\n=== ⓪ 選択と視聴開始の分離 ===')
  await runConsentCheck()
} catch (err) {
  ng.push(`⓪ の検証中に例外が発生した: ${err.message}`)
}

log('\n=== #1022 ライブ番組の軸・最初から・全局番組 ===')
try {
  await runIssue1022Acceptance()
} catch (err) {
  ng.push(`#1022 の検証中に例外が発生した: ${err.message}`)
}
try {
  await runIssue1022FrameChecks('chromium')
} catch (err) {
  ng.push(`#1022 フレーム挙動の検証中に例外が発生した: ${err.message}`)
}

const browser = await launchBrowser('chromium', { channel: 'chrome' })
try {
  await runChromiumChecks(browser)
} catch (err) {
  ng.push(`例外: ${err instanceof Error ? err.message : String(err)}`)
} finally {
  await browser.close()
  relay.stopping = true
  relayServer.closeAllConnections()
  relayServer.close()
  closeSync(FIXTURE_FD)
}

log('\n=== 結果 ===')
if (ng.length === 0) log('  すべて期待どおり')
else ng.forEach((f) => log('  NG: ' + f))
process.exit(ng.length === 0 ? 0 : 1)
