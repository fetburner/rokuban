// ARIB 字幕（issue #430）の受け入れ判定。jsdom では測れないものだけをここで見る
// （e2e/README.md）: VOD の `<track>` が実ブラウザで cue を読み込むこと。Vitest の
// `vi.mock` によるフェイクの配線検査では見えない（jsdom の <video> は実際の TextTrack
// 読み込みを行わない）。
//
// **mirakc も実チューナーも DB も要らない。** VOD は録画詳細ページの
// `/api/**` を丸ごと `page.route` で差し替え（lib.mjs の installApiStubs と同じ手）、ライブは
// `live.mjs` と違って `resolveServiceId` で実サーバーの DB へ問い合わせる経路を
// 使わず、`/api/sites` / `/api/sites/{site}/services` も自前で差し替える
// （このスクリプトは preview サーバー1つだけで完結する）。
//
// ライブの字幕は、このスクリプトでは判定しない。ライブは放送 TS の中継になり、字幕は
// 中継の TS から player が描くので、HLS の字幕 rendition を前提にした判定は意味が無くなった
// （ライブの字幕は E17-11 が扱う）。
//
//   cd web && pnpm build
//   pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs subtitles
import { ListRecordingsResponseItem, ListServicesResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
  recordingMedia,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const SITE = 'default'
const ng = []
const skipped = []

const recording = {
  id: 1,
  site: SITE,
  source: 'manual',
  serviceName: 'ＯＨＫ',
  channelType: 'GR',
  channel: '27',
  networkId: 32678,
  serviceId: 5168,
  eventId: 1,
  title: '字幕付き録画',
  startAt: '2026-01-01T12:00:00Z',
  durationMs: 1_800_000,
  status: 'finished',
  keepOriginal: 'always', media: recordingMedia(1, ['h264']), cmDetection: { state: 'disabled' },
  sizeBytes: 500_000_000,
  encodedAssets: [{ profile: 'h264', sizeBytes: 400_000_000 }],
  createdAt: '2026-01-02T12:30:00Z',
}

const NETWORK_ID = 1
const SERVICE_ID = 9101
const COMPOSITE_ID = NETWORK_ID * 100_000 + SERVICE_ID
const liveService = {
  id: COMPOSITE_ID,
  networkId: NETWORK_ID,
  serviceId: SERVICE_ID,
  name: 'テスト局',
  channelType: 'GR',
  channel: '99',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: false,
}

log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit(
  [
    ['recording', ListRecordingsResponseItem, recording],
    ['service', ListServicesResponseItem, liveService],
  ],
  ng,
)

await verifyBundleMatchesOrExit(URL_BASE, ng)

const engine = process.env.E2E_BROWSER ?? 'chromium'
const browser = await launchBrowser(engine)
log(`\n=== 実ブラウザ: ${engine} ===`)

// ============================================================
// ① VOD: UI の字幕ボタンで track.mode が showing になり、実ブラウザで cue を読み込み、
//    操作バーと重ならない負の VTTCue.line が適用される。
// ============================================================
log('\n=== ① VOD: <track> が実ブラウザで WebVTT の cue を読み込む ===')
{
  const vtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello\n\n00:00:02.000 --> 00:00:04.000\nWorld\n'

  const page = await browser.newPage()
  await installApiStubs(page, async ({ path: p, url, json, route }) => {
    if (p === '/api/sites') return json([SITE])
    if (p === '/api/capabilities') return json({ live: true })
    if (p === '/api/breakers') return json([])
    if (p === '/api/events') return sseKeepAlive(route)
    if (/^\/api\/media\/recordings\/\d+\/thumbnail$/.test(p)) return route.fulfill({ status: 404 })
    if (p === '/api/recordings' && route.request().method() === 'GET') return json([recording])
    if (/^\/api\/recordings\/\d+$/.test(p)) return json(recording)
    if (/^\/api\/media\/recordings\/\d+\/file$/.test(p)) {
      if (url.searchParams.get('track') === 'subtitles') {
        return route.fulfill({ status: 200, contentType: 'text/vtt; charset=utf-8', body: vtt })
      }
      // 動画本体はダミーバイト列でよい --- <track> の cue 読み込みは
      // <video> 自身のデコード成否と独立か（下の実測で確認する）。
      return route.fulfill({ status: 200, contentType: 'video/mp4', body: Buffer.alloc(1024) })
    }
    return json([])
  })

  await page.goto(`${URL_BASE}/recordings/1`, { waitUntil: 'domcontentloaded' })
  await page.locator('video').waitFor({ timeout: 15000 })
  await page.locator('[data-testid="player-controls"] button[aria-label="字幕"]').click()

  const result = await page.evaluate(async () => {
    const video = document.querySelector('video')
    const track = Array.from(video?.textTracks ?? []).find((item) => item.kind === 'subtitles')
    if (!track) return { trackFound: false }
    // cues が入っただけでは待ち終えない。負の cue.line が入るまで待つ。chromium は届いた分の
    // cue を <track> の load より先に見せる（本文を 2 回に分けて返すと、cue は約 50ms で見え、
    // load は本文を受け取り終えた約 500ms まで発火しなかった。実測）。ダミー動画は再生しないので
    // cuechange も来ず（同じ実測で 0 件）、update() が line を上げるのは load の後になる。
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const line = track.cues?.[0]?.line
      if (typeof line === 'number' && line < 0) break
      await new Promise((r) => setTimeout(r, 50))
    }
    return {
      trackFound: true,
      kind: track.kind,
      mode: track.mode,
      cueCount: track.cues?.length ?? null,
      cueLine: track.cues?.[0] && 'line' in track.cues[0] ? track.cues[0].line : null,
    }
  })

  if (!result.trackFound) {
    ng.push('① VOD: <video> に <track> が見つからない')
  } else if (result.kind !== 'subtitles') {
    ng.push(`① VOD: track.kind = ${result.kind}, want subtitles`)
  } else if (result.mode !== 'showing') {
    ng.push(`① VOD: track.mode = ${result.mode}, want showing from player settings`)
  } else if (!(result.cueCount > 0)) {
    ng.push(`① VOD: textTracks[0].cues.length = ${result.cueCount}, want > 0`)
  } else if (typeof result.cueLine !== 'number' || result.cueLine >= 0) {
    ng.push(`① VOD: cue.line = ${result.cueLine}, want a raised numeric line`)
  } else {
    log(`  OK: cues = ${result.cueCount}, cue.line = ${result.cueLine}`)
  }
  await page.close()
}

log('\n=== 測れなかった項目 ===')
if (skipped.length === 0) log('  なし')
else skipped.forEach((s) => log('  SKIP: ' + s))

await finish(ng, browser)

