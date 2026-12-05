// e2e-needs: db-state
// ライブ視聴（M4-4、issue #92。E17-9 で放送 TS の中継に替えた）の受け入れ判定。jsdom では
// 測れないものだけをここで見る（e2e/README.md）。**mirakc もチューナーも不要** --- 中継の
// 応答（`.../live/stream`）は Playwright の page.route でブラウザ側から差し替える。配るのは
// ffmpeg で作った MPEG-2 + AAC の 10 秒の TS。離脱と停滞（⑧・⑪）だけは、要求が閉じるかを
// 見るため、実時間で流す Node の HTTP サーバーへ向ける。
//
// 合格なら exit 0、1 つでも NG なら exit 1。ffmpeg / Chrome が無い環境では、
// その判定だけを「測れない」として報告し（NG にはしない）、残りは続行する。
//
// 前提:
//   - rokuban サーバーが起動していて、E2E_URL で指定した site に
//     E2E_LIVE_SERVICE_A / E2E_LIVE_SERVICE_B の 2 つの serviceId が
//     epg_services に存在する（DB へ直接 INSERT すれば足りる。mirakc からの
//     実 EPG 同期は不要）
//   - E2E_LIVE_NETWORK_ID がその 2 行の `network_id` と一致している（既定 1）。
//     `?service=<Service.id>` に載せる合成 id を実際の
//     `GET /api/sites/{site}/services` から引く（下記 `resolveServiceId`）ため、
//     食い違うとサービス一覧に見つからずここで落ちる
//   - ffmpeg が PATH にある（中継に返す TS の生成に使う。生成は初回だけで、
//     以降は `os.tmpdir()` にキャッシュされる）
//
// 詳しい手順・準備の SQL 例は docs/runbook/live.md §②。使い方だけ：
//   E2E_LIVE_NETWORK_ID=1 E2E_LIVE_SERVICE_A=9001 E2E_LIVE_SERVICE_B=9002 node e2e/run.mjs live
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureBroadcastTs, fulfillRange, launchBrowser, log, verifyBundleMatchesOrExit, recordingMedia, recordingTsUrl } from './lib.mjs'

const BASE_URL = process.env.E2E_URL ?? 'http://localhost:40773'
const SITE = process.env.E2E_LIVE_SITE ?? 'default'
// SERVICE_A / SERVICE_B / NETWORK_ID は SI の値（docs/runbook/live.md §② の
// SQL 投入例と同じ id 空間）のまま持つ --- DB へ投入する行そのものの id なので、
// 準備手順を変えずに済む。
const SERVICE_A = process.env.E2E_LIVE_SERVICE_A ?? '9001'
const SERVICE_B = process.env.E2E_LIVE_SERVICE_B ?? '9002'
const NETWORK_ID = process.env.E2E_LIVE_NETWORK_ID ?? '1'
const ISSUE_1022_ONLY = process.env.E2E_LIVE_1022_ONLY === '1'
const ISSUE_1022_CAPTURE_DIR = process.env.E2E_LIVE_1022_CAPTURE_DIR

const ng = []
const skipped = []

// ⓪ 配っている bundle が dist/ の現物と一致するか（web/e2e/README.md 参照）。
// resolveServiceId 等より先に見る --- 前提が崩れているとそちらが先に例外で
// 落ち、⓪ に一度も到達しないまま無関係なエラーだけが出てしまう。
if (!ISSUE_1022_ONLY || process.env.E2E_LIVE_1022_VERIFY_BUNDLE === '1') {
  await verifyBundleMatchesOrExit(BASE_URL, ng)
}

/**
 * resolveServiceId は SI の (networkId, serviceId) から `?service=` に載せる
 * `Service.id` を求める。
 *
 * issue #438: `/live` の URL は他画面と同じ `?service=<Service.id>` に統一した。
 * 合成規則（`networkId * 100000 + serviceId`）をここで複製せず、実際に
 * `GET /api/sites/{site}/services` を引いて対応する行の `id` を使う ---
 * mirakc の合成規則をフロント/e2e 側に複製しない（issue #208/#217 と同じ判断）。
 * 一致する行が無ければ、DB への投入内容と env の食い違いを名指しして落とす
 * （`?service=` を組み立てられないまま goto しても、既定の「番組を持つ先頭」に
 * フォールバックしてしまい、以降の判定が別のチャンネルを見てしまう）。
 */
async function resolveServiceId(networkId, serviceId) {
  const url = `${BASE_URL}/api/sites/${SITE}/services`
  // ステータスを先に見る --- 見ないと site 名を間違えたときの 404
  // （`ErrorResponse` オブジェクト）が `services.find is not a function` に化けて
  // 原因を名指ししない。接続不能（`fetch failed`）も URL 込みで言い直す。
  const res = await fetch(url).catch((cause) => {
    throw new Error(`${url} に接続できない（サーバーを起動しているか確認する）`, { cause })
  })
  if (!res.ok) {
    throw new Error(`${url} が ${res.status} を返した（E2E_LIVE_SITE=${SITE} を確認する）`)
  }
  const services = await res.json()
  const match = services.find(
    (s) => String(s.networkId) === String(networkId) && String(s.serviceId) === String(serviceId),
  )
  if (match === undefined) {
    throw new Error(
      `E2E_LIVE_NETWORK_ID=${networkId} / serviceId=${serviceId} が ` +
        `GET /api/sites/${SITE}/services に見つからない` +
        '（docs/runbook/live.md §② の投入例と E2E_LIVE_NETWORK_ID を確認する）',
    )
  }
  return match.id
}

const SERVICE_ID_A = ISSUE_1022_ONLY
  ? Number(NETWORK_ID) * 100_000 + Number(SERVICE_A)
  : await resolveServiceId(NETWORK_ID, SERVICE_A)
const SERVICE_ID_B = ISSUE_1022_ONLY
  ? Number(NETWORK_ID) * 100_000 + Number(SERVICE_B)
  : await resolveServiceId(NETWORK_ID, SERVICE_B)

const FIXTURE_DIR = path.join(os.tmpdir(), 'rokuban-e2e-live-fixture')
/** LIVE_TS_PATH は中継の応答に返す放送 TS（MPEG-2 + AAC、10 秒）。tmpdir にキャッシュする。 */
const LIVE_TS_PATH = path.join(FIXTURE_DIR, 'live-10s.ts')
const LIVE_TS_SECONDS = 10

/** ffmpegAvailable は ffmpeg が PATH にあるか。 */
function ffmpegAvailable() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * ensureLiveTs は中継の応答に返す TS を用意する。ffmpeg も無くキャッシュも無ければ false。
 * 作るのは初回だけで、以降は `ensureBroadcastTs` がキャッシュを返す。
 */
function ensureLiveTs() {
  if (!existsSync(LIVE_TS_PATH) && !ffmpegAvailable()) return false
  ensureBroadcastTs(LIVE_TS_PATH, LIVE_TS_SECONDS)
  return true
}

/** liveTsBody は中継に返す TS の本体（無ければ作る。ffmpeg が無いと例外）。 */
function liveTsBody() {
  return readFileSync(ensureBroadcastTs(LIVE_TS_PATH, LIVE_TS_SECONDS))
}

/**
 * liveStreamPathOf は中継の URL の末尾（`/services/<SI の serviceId>/live/stream`）。
 * 中継の URL に載るのは SI の id である（`lib/live.ts` の `liveStreamURL`）。
 */
const liveStreamPathOf = (serviceId) => `/services/${serviceId}/live/stream`

/**
 * liveReadyAttached はブラウザ側で評価する述語（映像の先頭まで読み込まれたか）。
 * ③ の再生そのものは別に見る。ここは「再生を始めた」ことの待ち合わせにだけ使う。
 */
const liveReadyAttached = () => (document.querySelector('video')?.readyState ?? 0) >= 1

/**
 * liveDiagnosticsBecameNumeric はブラウザ側で評価する述語（issue #476、E17-9 で先読みだけに替えた）。
 *
 * 計器（`[data-testid="live-diagnostics"]`）は「先読み n秒」だけを出す。`video.buffered` が
 * 空のときは「先読み—」なので、数値になったことを見る。「放送から」は出ない。
 */
const liveDiagnosticsBecameNumeric = () => {
  const el = document.querySelector('[data-testid="live-diagnostics"]')
  const text = el?.textContent ?? ''
  return /先読み\d+秒/.test(text)
}

/** sleep は指定ミリ秒待つ。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * waitUntil は述語が真になるまで（最大 timeoutMs）待つ。真になったら true。
 * 述語は Node 側で評価する（中継のサーバーの状態を見る）。
 */
async function waitUntil(predicate, timeoutMs) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (predicate()) return true
    await sleep(50)
  }
  return predicate()
}

/**
 * startRelay は放送 TS を実時間で流し続ける HTTP サーバーを立てる（⑧・⑪）。
 * 100 ms ごとに「ファイルの 1 秒あたりの長さ × 0.1」のバイトを書き、末尾に来たら先頭へ戻る。
 * `stallAfterSeconds` を渡すと、その秒数ぶんを流した後は書くのを止め、接続は開いたままにする
 * （映像が止まる状況を作る）。
 *
 * 接続ごとに `connections` へ `{ path, closed }` を積む。`closed` は `res` の close（クライアントの
 * 中断・ページ離脱）で真になる。`relay.port` は使うポート。`stop()` で全接続を閉じる。
 * 中継の応答は `Access-Control-Allow-Origin` を付ける（page.route の continue で別ポートへ向けるため）。
 */
async function startRelay({ stallAfterSeconds } = {}) {
  const bytes = liveTsBody()
  const bytesPerSecond = bytes.length / LIVE_TS_SECONDS
  const bytesPerTick = Math.ceil(bytesPerSecond * 0.1)
  const relay = { connections: [], port: 0 }
  const server = createServer((req, res) => {
    const connection = { path: req.url ?? '', closed: false }
    relay.connections.push(connection)
    res.writeHead(200, {
      'content-type': 'video/MP2T',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    })
    let offset = 0
    let sent = 0
    const timer = setInterval(() => {
      if (stallAfterSeconds !== undefined && sent >= bytesPerSecond * stallAfterSeconds) return
      const head = bytes.subarray(offset, Math.min(offset + bytesPerTick, bytes.length))
      res.write(head)
      const rest = bytesPerTick - head.length
      if (rest > 0) res.write(bytes.subarray(0, rest))
      offset = rest > 0 ? rest : offset + head.length
      sent += bytesPerTick
    }, 100)
    res.on('close', () => {
      clearInterval(timer)
      connection.closed = true
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  relay.port = server.address().port
  relay.open = (pathPart) =>
    relay.connections.filter((c) => !c.closed && c.path.includes(pathPart)).length
  relay.stop = () => {
    server.closeAllConnections()
    server.close()
  }
  return relay
}

/**
 * relayRouteFor は中継の要求を Node の中継へ向ける。ページ離脱で `res` が閉じることを、
 * 中継のサーバー側で観測するための配線（`page.route` の continue は URL を差し替えられる）。
 */
const relayRouteFor = (relay) => (route) =>
  route.continue({ url: `http://127.0.0.1:${relay.port}${new URL(route.request().url()).pathname}` })

/**
 * mockLiveRoutes は中継（`.../live/stream`）の応答と、ライブ画面の前提の API を差し替える。
 *   mode.stream: 'ok'（既定。TS を丸ごと返す）または 'busy'（⑤。503 と本文を返す）
 * `mode.stream` を書き換えると、以降の要求の応答が変わる（⑤ の 503 → 復帰）。
 * 配った本数は mode.servedStreams に数える。
 */
async function mockLiveRoutes(page, mode) {
  // ライブ画面はサーバーの live.enabled に連動する（issue #209）。判定を回すサーバーの config は
  // 既定（live.enabled: false）のことが多い --- 差し替えないと画面が
  // 「この環境ではライブ視聴が無効です」になり、判定が全滅する
  await page.route('**/api/capabilities', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ live: true, cmDetect: false }),
    })
  })

  await page.route('**/live/stream*', async (route) => {
    if (mode.stream === 'busy') {
      await route.fulfill({
        status: 503,
        contentType: 'text/plain',
        body: 'too many concurrent live sessions on this process',
      })
      return
    }
    mode.servedStreams = (mode.servedStreams ?? 0) + 1
    // この `video/MP2T` は中継の Content-Type の写し（`internal/streamer` の中継）。
    await route.fulfill({ status: 200, contentType: 'video/MP2T', body: liveTsBody() })
  })
}

/**
 * clickPlay は選択画面（issue #234 M7-1）の「再生」ボタンを押す。
 *
 * `pages/live.tsx` はチャンネルを選んだだけでは `LivePlayer` をマウントしない
 * （probe もセッションも起こさない。⓪ が直接見る）。①〜⑥は「再生」を押した
 * 後の挙動を見るものなので、`page.goto` の直後にこれを呼んで初めて
 * `LivePlayer` が現れる。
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
 * この判定が本来見たいのは「チャンネルを選ぶだけではプレイリスト/セグメント要求が飛ばない」
 * こと自体であり、実データ（H.264/AAC）や実再生は要らない --- ①〜⑥と違って
 * ffmpeg フィクスチャに依存せず、bundled Chromium だけで常に測れる。
 *
 * `web/e2e/README.md`「判定を足すときの規律」に沿って、要求件数の assert
 * （0 件であること）は、この判定を足す前の実装（チャンネルをタップした瞬間に
 * probe する版）で落ちることを確認済み。選択中の印の assert は、実サーバー +
 * 実 chromium に対して `pickInitialService` を `s.serviceId === requestedId` に
 * 変異させると落ちる（印が 2 件になり href も要求先と違う。exit 1）。変異を
 * 戻すと ⓪〜⑧ すべて緑（exit 0）。
 *
 * **当たり判定の広さ（`previewBox.width < 600`）の assert は未実行。**
 * issue #725 でこの assert を足した PR では e2e スクリプト自体を一度も
 * 実行していない（サーバーもテストデータも無い）ため、実サーバー + 実
 * ブラウザに対して実際に落ちる/通ることは未確認。ただし「角を押す判定が
 * 旧実装（面全体が div で、中央の小さい <button> だけが aria-label を持つ）
 * でも通ってしまうこと」と「幅で見れば旧実装 51px / 新実装 768px と大きく
 * 割れること」は Chromium（viewport 960x640）で実測済み --- 判定手段として
 * この閾値を選んだ根拠はその実測にある。
 */
async function runConsentCheck() {
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
    const requestLog = []
    page.on('request', (req) => requestLog.push(req.url()))

    await page.route('**/api/capabilities', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ live: true, cmDetect: false }),
      }),
    )
    // 実データは要らない --- 要求そのものの有無だけを見る（decode まではしない）
    await page.route('**/live/stream*', (route) =>
      route.fulfill({ status: 200, contentType: 'video/MP2T', body: Buffer.from([0x47]) }),
    )

    // 同じ serviceId を持つ別 network が居る構成でも `Service.id`（合成 id）
    // なら正しい方が選ばれること（issue #291 の根。#438 で `?service=` に統一）を
    // 実ブラウザで踏む。
    //
    // **開くのは B。** 既定のフォールバック先（`pickInitialService` の「番組を
    // 持つ先頭」）と要求先が同じチャンネルだと、下の「選択中の印」の assert は
    // 「要求した id が効いた」と「一致に失敗して既定に落ちた」を区別できない ---
    // runbook の投入例（A: remoteControlKeyId 1 / B: 2）では `orderServices` の
    // 先頭が必ず A になるので、A で判定していたときは `pickInitialService` を
    // `s.serviceId === requestedId` に変異させても ⓪ が緑のまま通った（実測）。
    await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_B}`, {
      waitUntil: 'networkidle',
    })

    const requestsAfterOpen = requestLog.filter((u) => u.includes('/live/stream'))
    log(`  直開き直後の中継の要求数: ${requestsAfterOpen.length}`)
    if (requestsAfterOpen.length > 0) {
      ng.push(
        `⓪ 直開きだけで中継の要求が ${requestsAfterOpen.length} 件飛んだ` +
          '（選択は再生ボタンで開始する契約に反する）',
      )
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

    requestLog.length = 0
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
    // 中継は Worker が取るので、ページの performance のリソース表示には出ない。Playwright の要求で見る。
    const streamWaiter = page
      .waitForRequest((request) => request.url().includes('/live/stream'), { timeout: 10000 })
      .then(() => true, () => false)
    await preview.click({ position: { x: 4, y: 4 } })
    const fired = await streamWaiter
    log(`  選択プレビューの角を押した後に中継の要求が飛んだ: ${fired ? 'YES' : 'NO'}`)
    if (!fired) ng.push('⓪ 選択プレビューの角を押しても中継の要求が飛ばない')

    // --- ⓪' 再生中に別チャンネルへ切り替えても、押していない方の中継の
    // 要求が飛ばない ---
    //
    // レビューで発見された穴（PR #259）: 再生状態のリセットを `useEffect` で
    // 行うと、`selectedServiceId` が A→B に変わった直後の 1 コミットだけ古い
    // 再生中フラグが残っていて `LivePlayer` が B の serviceId で透過的に
    // マウントされ、その 1 回の probe が実際に飛ぶ（`AbortController.abort()`
    // では取り消せない --- `internal/streamer/session.go` のセッションは
    // `context.WithCancel(context.Background())` で回る）。「A を再生 → B の
    // チャンネルリンクをクリック（再生は押さない）→ B 向け要求が 0 件」を
    // 確認することで、この透過マウント自体が起きないことを実ブラウザで固定する
    if (fired) {
      requestLog.length = 0
      await page
        .locator(`nav[aria-label="チャンネル一覧"] a[href*="service=${SERVICE_ID_A}"]`)
        .click()
      // 「再生」ボタンが A 向けに再表示される（= 選択状態に戻った）のを待つことで、
      // 一連の再レンダー（切替の 1 回目のコミット・再生状態のリセット）が
      // 落ち着いたことを確認する。ここで待たずに数えると「まだ再レンダーが
      // 済んでいないだけ」を「透過マウントが起きなかった」と誤って合格にする
      await page.getByRole('button', { name: /再生/ }).waitFor({ timeout: 10000 })
      const switchedRequestsWithoutPlay = requestLog.filter((u) =>
        u.includes(`/services/${SERVICE_A}/live/`),
      )
      log(
        `  A のリンクを押しただけ（再生は押さない）での A 向け要求数: ` +
          `${switchedRequestsWithoutPlay.length}`,
      )
      if (switchedRequestsWithoutPlay.length > 0) {
        ng.push(
          `⓪' 再生中に別チャンネルへ切り替えると、押していない A へ` +
            `${switchedRequestsWithoutPlay.length} 件の要求が飛んだ（選択と視聴開始の分離が` +
            '切替の瞬間には成立していない）',
        )
      }
    }
  } finally {
    await browser.close()
  }
}

if (!ISSUE_1022_ONLY) {
  log('\n=== ⓪ 選択と視聴開始の分離（issue #234 M7-1。ffmpeg 不要） ===')
  try {
    await runConsentCheck()
  } catch (err) {
    ng.push(`⓪ の検証中に例外が発生した: ${err.message}`)
  }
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
    page.on('request', (request) => {
      requestLog.push({ method: request.method(), url: request.url() })
      if (request.url().includes('/programs')) programRequests.push({ method: request.method(), url: request.url() })
    })

    const now = Date.now()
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
    await page.route('**/live/stream*', (route) =>
      route.fulfill({ status: 200, contentType: 'video/MP2T', body: liveTsBody() }),
    )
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
    await page.route('**/api/reservations', (route) =>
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

    // Arm one response waiter per site before navigation. This replaces a fixed
    // sleep and ensures the request log is complete before cardinality checks.
    const unfilteredProgramResponses = ['default', 'secondary'].map((site) =>
      page.waitForResponse((response) => {
        const url = new URL(response.url())
        return response.request().method() === 'GET' && url.pathname === `/api/sites/${site}/programs` && !url.searchParams.has('service')
      }, { timeout: 15000 }).catch(() => null),
    )

    await page.goto(`${BASE_URL}/live?site=default&service=109001`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('link', { name: /放送局 A/ }).waitFor({ timeout: 15000 })
    const siteProgramResponses = await Promise.all(unfilteredProgramResponses)
    for (const [index, response] of siteProgramResponses.entries()) {
      if (!response) ng.push(`#1022 ${['default', 'secondary'][index]} の全局番組レスポンスが返らない`)
    }
    log(`  #1022 observed program requests: ${JSON.stringify(programRequests)}`)

    const unfilteredBySite = Object.fromEntries(['default', 'secondary'].map((site) => [
      site,
      programRequests.filter(({ method, url: raw }) => {
        const url = new URL(raw)
        return method === 'GET' && url.pathname === `/api/sites/${site}/programs` && !url.searchParams.has('service')
      }),
    ]))
    log(`  #1022 unfiltered programs requests per site: ${JSON.stringify(Object.fromEntries(Object.entries(unfilteredBySite).map(([site, rows]) => [site, rows.length])))}`)
    for (const site of ['default', 'secondary']) {
      if (unfilteredBySite[site].length !== 1) {
        ng.push(`#1022 ${site} の番組一覧要求が未絞込で 1 回ではない（${unfilteredBySite[site].length} 回）`)
      }
      for (const { url: raw } of unfilteredBySite[site]) {
        const url = new URL(raw)
        const start = Date.parse(url.searchParams.get('start') ?? '')
        const end = Date.parse(url.searchParams.get('end') ?? '')
        if (!Number.isFinite(start) || !Number.isFinite(end) || end - start > 2 * 60_000 || end <= start) {
          ng.push(`#1022 ${site} の番組一覧要求が短い正の時間窓ではない (${raw})`)
        }
      }
    }
    const selectedProgramRequests = programRequests.filter(({ method, url: raw }) => {
      const url = new URL(raw)
      return method === 'GET' && url.pathname === '/api/sites/default/programs' && url.searchParams.getAll('service').includes('109001')
    })
    if (selectedProgramRequests.length !== 1) {
      ng.push(`#1022 選択局 service=109001 の番組要求を 1 回維持していない (${selectedProgramRequests.length} 回)`)
    }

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
      await page.getByRole('button', { name: '最初から' }).click()
      const recordingMaster = await recordingMasterWaiter
      if (!recordingMaster) ng.push('#1022 最初からで Recording.media.playbackUrl を要求しない')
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
        const liveStreamBefore = requestLog.filter((request) =>
          request.url.includes('/networks/1/services/9001/live/stream'),
        ).length
        const freshLiveStreamWaiter = page.waitForRequest((request) =>
          request.url().includes('/networks/1/services/9001/live/stream'),
        { timeout: 10000 }).catch(() => null)
        await returnLive.click()
        const freshLiveStream = await freshLiveStreamWaiter
        const liveStreamAfter = requestLog.filter((request) =>
          request.url.includes('/networks/1/services/9001/live/stream'),
        ).length
        if (!freshLiveStream || liveStreamAfter <= liveStreamBefore) ng.push('#1022 録画の軸の印から新しい中継の要求で戻らない')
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
  if (!ensureLiveTs()) {
    skipped.push('#1022 フレーム挙動（ffmpeg が無く実再生できない）')
    return
  }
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
      await page.route('**/api/reservations', json([]))
      await page.route('**/live/stream*', (route) =>
        route.fulfill({ status: 200, contentType: 'video/MP2T', body: liveTsBody() }),
      )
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

log('\n=== #1022 ライブ番組の軸・最初から・全局番組 ===')
try {
  await runIssue1022Acceptance()
} catch (err) {
  ng.push(`#1022 の検証中に例外が発生した: ${err.message}`)
}
try {
  await runIssue1022FrameChecks(process.env.E2E_LIVE_1022_ENGINE ?? 'chromium')
} catch (err) {
  ng.push(`#1022 フレーム挙動の検証中に例外が発生した: ${err.message}`)
}
if (process.env.E2E_LIVE_1022_ONLY === '1') {
  log('\n=== #1022 RED/GREEN 結果 ===')
  if (ng.length === 0) log('  すべて期待どおり')
  else ng.forEach((failure) => log('  NG: ' + failure))
  process.exit(ng.length === 0 ? 0 : 1)
}

/** PLAYER_CHUNK は player（`@mpeg2toh264/player`）の動的 import チャンク。`dist/assets` の `dist-*.js`。 */
const PLAYER_CHUNK = /\/assets\/dist-[^/]+\.js(\?.*)?$/

/** runChromiumChecks は bundled Chromium で測れる①⑤⑧を実行する（H.264/AAC は decode できないので再生は見ない）。 */
async function runChromiumChecks(browser) {
  const viewport = { width: 960, height: 640 }

  // --- ① player の動的 import（再生を押す前は読まず、押した後に読む） ---
  log('\n=== ① player の動的 import ===')
  {
    const page = await browser.newPage({ viewport })
    const chunkLog = []
    page.on('request', (req) => {
      if (PLAYER_CHUNK.test(req.url())) chunkLog.push(req.url())
    })
    await mockLiveRoutes(page, { stream: 'ok' })
    await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_A}`, { waitUntil: 'networkidle' })
    const beforePlay = chunkLog.length
    log(`  再生を押す前の player チャンクの要求: ${beforePlay} 件`)
    if (beforePlay > 0) ng.push('① 再生を押す前に player のチャンク（assets/dist-*.js）を読んでいる（動的 import になっていない）')
    await clickPlay(page)
    await page.waitForSelector('video', { timeout: 15000 })
    log(`  再生を押した後の player チャンクの要求: ${chunkLog.length} 件`)
    if (chunkLog.length === 0) ng.push('① 再生を押しても player のチャンク（assets/dist-*.js）を読まない')
    await page.close()
  }

  // --- ⑤ 503（本文つき）→ 取り直しの容量エラー → 再読み込みで復帰 ---
  log('\n=== ⑤ 503 のエラー表示 → 再読み込みで復帰 ===')
  {
    const page = await browser.newPage({ viewport })
    const streamLog = []
    page.on('request', (req) => {
      if (req.url().includes('/live/stream')) streamLog.push(req.method())
    })
    const mode = { stream: 'busy' }
    await mockLiveRoutes(page, mode)
    await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_A}`, { waitUntil: 'networkidle' })
    streamLog.length = 0
    await clickPlay(page)

    const title = page.getByText('いま視聴できません（チューナー不足または同時視聴数の上限）。')
    const guidance = page.getByText(/チャンネルを切り替えた直後は/)
    const body = page.getByText('too many concurrent live sessions on this process')
    const shown = await Promise.all([
      title.waitFor({ timeout: 10000 }).then(() => true, () => false),
      guidance.waitFor({ timeout: 10000 }).then(() => true, () => false),
      body.waitFor({ timeout: 10000 }).then(() => true, () => false),
    ])
    log(`  見出し / 案内 / 本文: ${shown.map((s) => (s ? 'YES' : 'NO')).join(' / ')}`)
    if (!shown[0]) ng.push('⑤ 503 で容量エラーの見出しが出ない')
    if (!shown[1]) ng.push('⑤ 503 で「チャンネルを切り替えた直後は」の案内が出ない')
    if (!shown[2]) ng.push('⑤ 503 の本文がそのまま表示されない')

    const gets = streamLog.filter((method) => method === 'GET').length
    log(`  再読み込みを押す前の /live/stream の GET: ${gets} 件`)
    if (gets !== 2) {
      ng.push(`⑤ 503 のあと再読み込みの前の /live/stream の GET が ${gets} 件（player の 1 回 + 取り直しの 1 回で 2 件でなければならない）`)
    }

    mode.stream = 'ok'
    const retry = page.getByRole('button', { name: '再読み込み' })
    if ((await retry.count()) === 0) {
      ng.push('⑤ 再読み込みボタンが見つからない')
    } else {
      const before = streamLog.length
      await retry.click()
      const requested = await waitUntil(() => streamLog.length > before, 10000)
      if (!requested) ng.push('⑤ 再読み込みを押しても /live/stream の新しい要求が出ない')
      const recovered = await page
        .waitForFunction(liveReadyAttached, undefined, { timeout: 10000 })
        .then(() => true, () => false)
      log(`  再読み込みで復帰した: ${recovered ? 'YES' : 'NO'}`)
      if (!recovered) ng.push('⑤ 再読み込みを押しても復帰しない（映像が読み込まれない）')
    }
    await page.close()
  }

  // --- ⑧ 離脱（チャンネル切替・画面遷移・ページを離れる）で中継の要求が閉じる ---
  log('\n=== ⑧ 離脱で中継の要求が閉じる ===')
  const relay = await startRelay()
  const openA = () => relay.open(liveStreamPathOf(SERVICE_A))
  const openB = () => relay.open(liveStreamPathOf(SERVICE_B))
  /** newRelayPage は中継を Node の relay へ向けたページを作り、A を再生の手前まで開く。 */
  const newRelayPage = async () => {
    const page = await browser.newPage({ viewport })
    await mockLiveRoutes(page, { stream: 'ok' })
    await page.route('**/live/stream*', relayRouteFor(relay))
    await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_A}`, { waitUntil: 'networkidle' })
    await clickPlay(page)
    const started = await waitUntil(() => openA() > 0, 15000)
    if (!started) ng.push('⑧ 準備: チャンネル A の中継の要求が開かない')
    return page
  }
  try {
    // (a) チャンネル A で再生 → B に切り替えると、A の要求が 3 秒以内に閉じ、B の要求が来る
    {
      const page = await newRelayPage()
      await page.locator(`nav[aria-label="チャンネル一覧"] a[href*="service=${SERVICE_ID_B}"]`).click()
      await page.getByRole('button', { name: /再生/ }).waitFor({ timeout: 10000 })
      await page.getByRole('button', { name: /再生/ }).click()
      const aClosed = await waitUntil(() => openA() === 0, 3000)
      const bOpened = await waitUntil(() => openB() > 0, 5000)
      log(`  (a) 切替後 3 秒以内に A の要求が閉じた: ${aClosed ? 'YES' : 'NO'}（開いたまま ${openA()} 件）`)
      log(`  (a) B の要求が来た: ${bOpened ? 'YES' : 'NO'}`)
      if (!aClosed) ng.push(`⑧ チャンネル切替で A の中継の要求が 3 秒以内に閉じない（開いたまま ${openA()} 件）`)
      if (!bOpened) ng.push(`⑧ 切替先 B の中継の要求が来ない（開いた要求 ${openB()} 件）`)
      await page.close()
    }
    // (b) 再生中に SPA 内の別画面（番組表）へ移ると、3 秒以内に閉じる
    {
      const page = await newRelayPage()
      await page.locator('a[href="/programs"]:visible').first().click()
      const closed = await waitUntil(() => openA() === 0, 3000)
      log(`  (b) 番組表へ移って 3 秒以内に閉じた: ${closed ? 'YES' : 'NO'}（開いたまま ${openA()} 件）`)
      if (!closed) ng.push(`⑧ 再生中に番組表へ移ると、3 秒以内に中継の要求が閉じない（開いたまま ${openA()} 件）`)
      await page.close()
    }
    // (c) 再生中にページを離れる（about:blank）と、3 秒以内に閉じる
    {
      const page = await newRelayPage()
      await page.goto('about:blank')
      const closed = await waitUntil(() => openA() === 0, 3000)
      log(`  (c) ページを離れて 3 秒以内に閉じた: ${closed ? 'YES' : 'NO'}（開いたまま ${openA()} 件）`)
      if (!closed) ng.push(`⑧ 再生中にページを離れると、3 秒以内に中継の要求が閉じない（開いたまま ${openA()} 件）`)
      await page.close()
    }
  } finally {
    relay.stop()
  }
}

/** runChromeChecks は実 Chrome でしか測れない③⑦⑪を実行する。Chrome が無ければ未測定として報告する。 */
async function runChromeChecks() {
  let chromeBrowser = null
  try {
    chromeBrowser = await launchBrowser('chromium', { channel: 'chrome' })
  } catch {
    chromeBrowser = null
  }
  if (!chromeBrowser) {
    log('  ローカルの Google Chrome が見つからないため測れない（bundled Chromium は H.264/AAC 非対応）')
    skipped.push('③⑦⑪ は Chrome チャンネルが無いため未測定')
    return
  }
  try {
    await checkPlaybackInChrome(chromeBrowser)
    await checkEndOfResponse(chromeBrowser)
    await checkStallInChrome(chromeBrowser)
  } finally {
    await chromeBrowser.close()
  }
}

/** checkPlaybackInChrome は③。映像が進み、先読みの計器が数値になる。 */
async function checkPlaybackInChrome(browser) {
  log('\n=== ③ 実再生（video.currentTime が進み、計器が先読みの数値になる） ===')
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
  try {
    await mockLiveRoutes(page, { stream: 'ok' })
    await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_A}`, { waitUntil: 'networkidle' })
    await clickPlay(page)
    await page.waitForFunction(liveReadyAttached, undefined, { timeout: 15000 })
    await page.evaluate(() => document.querySelector('video').play())
    const sampleVideo = () =>
      page.evaluate(() => {
        const v = document.querySelector('video')
        return { t: v.currentTime, w: v.videoWidth, r: v.readyState }
      })
    const before = await sampleVideo()
    await page.waitForTimeout(3000)
    const after = await sampleVideo()
    log(`  currentTime: ${before.t.toFixed(2)} → ${after.t.toFixed(2)}`)
    log(`  videoWidth: ${after.w}, readyState: ${after.r}`)
    if (!(after.t > before.t)) ng.push('③ 3 秒待っても currentTime が進まない')
    if (!(after.w > 0)) ng.push('③ videoWidth が 0（映像が実際にデコードされていない）')
    if (!(after.r >= 3)) ng.push(`③ readyState が ${after.r}（3 未満。再生可能な量のデータが届いていない）`)

    try {
      await page.waitForFunction(liveDiagnosticsBecameNumeric, undefined, { timeout: 10000 })
      const text = await page.evaluate(() => document.querySelector('[data-testid="live-diagnostics"]')?.textContent ?? '')
      log(`  計器: ${text}`)
      if (text.includes('NaN')) ng.push(`③ 計器に NaN が描画された（${text}）`)
    } catch {
      ng.push('③ 計器が「先読み n秒」の数値にならない（video.buffered から値を読めていない可能性がある）')
    }
  } catch (err) {
    ng.push(`③ 実再生の検証中に例外が発生した: ${err.message}`)
  } finally {
    await page.close()
  }
}

/** checkEndOfResponse は⑦。応答の TS を再生し終えてから中立のエラーになり、再読み込みで取り直す。 */
async function checkEndOfResponse(browser) {
  log('\n=== ⑦ 応答の終わり（先読みを再生し終えてから中立のエラー） ===')
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
  const mode = { stream: 'ok' }
  try {
    await mockLiveRoutes(page, mode)
    await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_A}`, { waitUntil: 'networkidle' })
    await clickPlay(page)
    // 読み込みが始まるか、もう中立のエラーが出ているまで待つ（早く失敗する実装でも判定が落ちるように）
    await page.waitForFunction(
      () =>
        (document.querySelector('video')?.readyState ?? 0) >= 1 ||
        document.body.innerText.includes('ライブ視聴でエラーが発生しました。'),
      undefined,
      { timeout: 15000 },
    )
    await page.evaluate(() => {
      window.__maxT = 0
      setInterval(() => {
        const v = document.querySelector('video')
        if (v) window.__maxT = Math.max(window.__maxT, v.currentTime)
      }, 50)
    })
    await page.evaluate(() => document.querySelector('video')?.play().catch(() => {}))
    const neutral = page.getByText('ライブ視聴でエラーが発生しました。')
    const shown = await neutral.waitFor({ timeout: 25000 }).then(() => true, () => false)
    if (!shown) {
      ng.push('⑦ 応答の TS を再生し終えても中立のエラーが出ない')
      return
    }
    const maxT = await page.evaluate(() => window.__maxT)
    log(`  中立のエラーが出たときの映像の位置: ${maxT.toFixed(2)} 秒（TS は ${LIVE_TS_SECONDS} 秒）`)
    if (maxT < 8.5) ng.push(`⑦ 先読みを再生し終える前（${maxT.toFixed(2)} 秒）に中立のエラーになった`)

    const before = mode.servedStreams ?? 0
    const retry = page.getByRole('button', { name: '再読み込み' })
    if ((await retry.count()) === 0) {
      ng.push('⑦ 中立のエラーに再読み込みボタンが無い')
    } else {
      await retry.click()
      const again = await waitUntil(() => (mode.servedStreams ?? 0) > before, 10000)
      if (!again) ng.push('⑦ 中立のエラーの再読み込みで /live/stream の新しい要求が出ない')
    }
  } catch (err) {
    ng.push(`⑦ 応答の終わりの検証中に例外が発生した: ${err.message}`)
  } finally {
    await page.close()
  }
}

/**
 * checkStallInChrome は⑪。映像が止まると 12 秒（liveStallTimeoutMs）で中立のエラーになり、
 * 中継の要求は閉じる。中継は 4 秒ぶんを流した後、書くのを止めて接続は開いたままにする。
 */
async function checkStallInChrome(browser) {
  log('\n=== ⑪ 映像が止まったら中立のエラー・要求は閉じる ===')
  const relay = await startRelay({ stallAfterSeconds: 4 })
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
  try {
    await mockLiveRoutes(page, { stream: 'ok' })
    await page.route('**/live/stream*', relayRouteFor(relay))
    await page.goto(`${BASE_URL}/live?service=${SERVICE_ID_A}`, { waitUntil: 'networkidle' })
    await clickPlay(page)
    await page.waitForFunction(liveReadyAttached, undefined, { timeout: 15000 })
    await page.evaluate(() => {
      window.__lastProgress = Date.now()
      let last = -1
      // 進んだ（増えた）ときだけ数える。エラーの後に要素が 0 へ戻るのを「進んだ」と数えると、
      // 中立のエラーが停滞の検出より前に出たように見える（実測: 停滞の 12 秒が 267 ms になった）。
      setInterval(() => {
        const v = document.querySelector('video')
        if (!v) return
        if (v.currentTime > last) {
          last = v.currentTime
          window.__lastProgress = Date.now()
        }
      }, 100)
    })
    await page.evaluate(() => document.querySelector('video').play())
    const neutral = page.getByText('ライブ視聴でエラーが発生しました。')
    const shown = await neutral.waitFor({ timeout: 40000 }).then(() => true, () => false)
    if (!shown) {
      ng.push('⑪ 映像が止まっても 40 秒以内に中立のエラーが出ない')
      return
    }
    const silentMs = await page.evaluate(() => Date.now() - window.__lastProgress)
    log(`  映像が止まってから中立のエラーまで: ${silentMs} ms`)
    if (silentMs < 10000) ng.push(`⑪ 映像が止まる前（${silentMs} ms）に中立のエラーになった（停滞の判定ではない）`)
    if (silentMs > 20000) ng.push(`⑪ 映像が止まってから 20 秒を超えてエラーになった（${silentMs} ms）`)
    const closed = await waitUntil(() => relay.open('/live/stream') === 0, 3000)
    log(`  エラーの後 3 秒以内に中継の要求が閉じた: ${closed ? 'YES' : 'NO'}`)
    if (!closed) ng.push(`⑪ 停滞のエラーの後も中継の要求が閉じない（開いたまま ${relay.open('/live/stream')} 件）`)
  } catch (err) {
    ng.push(`⑪ 停滞の検証中に例外が発生した: ${err.message}`)
  } finally {
    await page.close()
    relay.stop()
  }
}

const hasFixture = ensureLiveTs()
if (!hasFixture) {
  log('ffmpeg が見つからないため、中継に返す放送 TS を作れない。①③⑤⑦⑧⑪ を測れないとして報告する')
  // **未測定を「すべて期待どおり」に混ぜない。** TS が無いと ③⑦⑪ も一度も走らないので、
  // 数え漏らすと何も測っていない緑になる
  skipped.push('ffmpeg が無いため ①③⑤⑦⑧⑪ すべて未測定')
}

if (hasFixture) {
  const browser = await launchBrowser()
  try {
    await runChromiumChecks(browser)
  } catch (err) {
    ng.push(`①⑤⑧ の検証中に例外が発生した: ${err.message}`)
  } finally {
    await browser.close()
  }
  try {
    await runChromeChecks()
  } catch (err) {
    ng.push(`③⑦⑪ の検証中に例外が発生した: ${err.message}`)
  }
}

log('\n=== 結果 ===')
if (ng.length === 0) log('  すべて期待どおり')
else ng.forEach((f) => log('  NG: ' + f))
if (skipped.length > 0) {
  log('  未測定（NG ではない）:')
  skipped.forEach((s) => log('    - ' + s))
}

process.exit(ng.length === 0 ? 0 : 1)
