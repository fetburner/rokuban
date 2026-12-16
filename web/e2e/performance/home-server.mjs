// ホームの時系列計測（home-timeline.mjs）が使う固定応答サーバー。
//
// 本番ビルドの dist を Go の配信と同じ圧縮・Cache-Control で返し、API とメディアは固定の
// 内容を返す。応答の遅れをエンドポイントごとに指定できるので、API の遅れだけを動かして
// 比べられる。実 DB の処理時間は含まない（run.mjs のハーネスが測る側）。
// Go と揃えた点: internal/api/spa.go（immutable / no-cache / SPA フォールバック）、
// internal/api/compression.go（1024 バイト未満は圧縮しない、静的は gzip 6、JSON は gzip 1）。
// HTTP/1.1 のままなので、ブラウザの同時接続数（SSE が 1 本を占有する）も本番の直配信と同じになる。
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { gzipSync } from 'node:zlib'

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json',
}
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json'])

// DEFAULT_DELAYS_MS は、録画 1 万件の seed の実 API でホームを開いたときの所要時間の中央値の近似
// （lighthouse.yml の成果物の network-requests にある、回線を絞る前の観測値）。
export const DEFAULT_DELAYS_MS = Object.freeze({
  // schedule（/api/reservations/schedule）は観測値が無いので、reservations と同じにしておく。
  continue: 18, finished: 50, recording: 20, failed: 35, reservations: 20, schedule: 20,
  breakers: 8, overages: 15, capabilities: 5, sites: 5,
})

/** makeHomeMedia は主サムネイル・小サムネイル・30 分の encoded MP4 を dir に一度だけ作る。 */
export function makeHomeMedia(dir) {
  mkdirSync(dir, { recursive: true })
  const media = { poster: join(dir, 'poster.jpg'), small: join(dir, 'small.jpg'), video: join(dir, 'video.mp4') }
  const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', '-y', ...args])
  const segment = join(dir, 'segment.mp4')
  if (!existsSync(media.video)) {
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30000/1001',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '60',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-b:v', '3M', '-g', '60', '-c:a', 'aac', segment)
    // faststart は付けない。encode の既定の出力と同じく moov が末尾に来る。
    // 途中で止めた出力を次の実行が使わないよう、書き終えてから名前を付ける。
    const partial = join(dir, 'partial.mp4')
    ffmpeg('-stream_loop', '29', '-i', segment, '-c', 'copy', partial)
    renameSync(partial, media.video)
  }
  // サムネイルの画質は internal/thumbnail と同じ（本体 -q:v 2、小 672x378 -q:v 4）。
  ffmpeg('-ss', '3', '-i', media.video, '-frames:v', '1', '-q:v', '2', media.poster)
  ffmpeg('-i', media.poster, '-vf', 'scale=672:378:flags=lanczos', '-frames:v', '1', '-q:v', '4', media.small)
  return media
}

function recording(now, id, extra = {}) {
  const start = now - 3_600_000 - id * 7 * 60_000
  const iso = (ms) => new Date(ms).toISOString()
  return {
    id, site: 'default', source: 'rule', serviceName: `放送局 ${id % 48 + 1}`, channelType: 'GR', channel: '13',
    networkId: 32736, serviceId: 1025 + id % 48, eventId: 1000 + id,
    title: `群青の港春 第${id}話 「海辺の便り」`,
    description: '選りすぐりの映像を全編でお送りします。再放送・字幕あり。ゲストは街の案内人。',
    genres: [{ lv1: id % 12, lv2: 0, un1: 0, un2: 0 }],
    startAt: iso(start), durationMs: 1_800_000, status: 'finished', keepOriginal: 'always',
    startedAt: iso(start), endedAt: iso(start + 1_800_000), createdAt: iso(start),
    sizeBytes: 2_000_000_000, encodedAssets: [{ profile: 'h264', sizeBytes: 675_000_000 }],
    media: {
      thumbnailUrl: `/api/media/recordings/${id}/thumbnail`,
      thumbnailSmallUrl: `/api/media/recordings/${id}/thumbnail?size=small`,
      thumbnailXsmallUrl: `/api/media/recordings/${id}/thumbnail?size=xsmall`,
      seekTilesUrl: `/api/media/recordings/${id}/seek-tiles`,
      encoded: [{
        profile: 'h264', url: `/api/media/recordings/${id}/file?profile=h264`,
        subtitlesUrl: `/api/media/recordings/${id}/file?profile=h264&track=subtitles`,
      }],
    },
    cmDetection: { state: 'disabled' },
    ...extra,
  }
}

/** homeFixtures は API が返す固定の内容を作る。続きからの主役は id 1、完了録画の主役は id 101。 */
export function homeFixtures(now = Date.now()) {
  const range = (n, f) => Array.from({ length: n }, (_, i) => f(i))
  const iso = (ms) => new Date(ms).toISOString()
  const reservations = range(200, (i) => ({
    site: 'default', programId: 3_273_601_025_000_00 + i, source: 'manual', state: 'active',
    title: `気象の窓春 第${i + 1}話「雲の向こうへ」`, serviceName: `放送局 ${i % 48 + 1}`, channelType: 'GR',
    startAt: iso(now + 3_600_000 + i * 1_800_000), durationMs: 1_800_000,
    createdAt: iso(now), updatedAt: iso(now), skip: false, series: '気象の窓春',
  }))
  return {
    continue: range(6, (i) => recording(now, i + 1, { resumePositionMs: 600_000 })),
    finished: range(20, (i) => recording(now, i + 101)),
    recording: [recording(now, 201, { status: 'recording', startAt: iso(now - 600_000), startedAt: iso(now - 600_000), endedAt: undefined, encodedAssets: undefined })],
    failed: [],
    reservations,
    // ホームは予約を /api/reservations/schedule から読む。項目は Reservation の部分集合で、シリーズと日時を持たない。
    schedule: reservations.map(({ createdAt: _createdAt, updatedAt: _updatedAt, series: _series, ...item }) => item),
    breakers: [], overages: [], capabilities: { live: false, cmDetect: false }, sites: ['default'],
  }
}

function apiKey(url) {
  const { pathname, searchParams } = url
  if (pathname === '/api/recordings') return searchParams.get('status') ?? 'unknown'
  return {
    '/api/recordings/continue-watching': 'continue', '/api/reservations': 'reservations',
    '/api/reservations/schedule': 'schedule',
    '/api/breakers': 'breakers', '/api/capacity/overages': 'overages',
    '/api/capabilities': 'capabilities', '/api/sites': 'sites',
  }[pathname]
}

/**
 * startHomeServer は dist と固定応答を loopback の空きポートで配る。
 * state.scenario（delays / continueCount / splitFontOrigin）は要求ごとに読むので、サーバーを立て直さずに
 * 切り替えられる。splitFontOrigin のときは、CSS の webfont の参照先を 2 つ目のポート（別オリジン）にする。
 */
export async function startHomeServer({ dist, media, fixtures = homeFixtures() }) {
  const state = { scenario: {}, unknown: [] }
  const gzipCache = new Map()

  const send = (req, res, status, headers, body, level) => {
    const gzip = level !== undefined && body.length >= 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')
    const out = gzip ? gzipSync(body, { level }) : body
    res.writeHead(status, {
      ...headers, ...(gzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}), 'Content-Length': out.length,
    })
    res.end(out)
  }

  function sendFile(req, res, path, contentType) {
    const { size } = statSync(path)
    const headers = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=0, must-revalidate' }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = range && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` })
      res.end()
      return
    }
    res.writeHead(range ? 206 : 200, {
      ...headers, 'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    })
    const stream = createReadStream(path, { start, end })
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  }

  function serveStatic(req, res, pathname) {
    let file = join(dist, pathname)
    const exists = pathname !== '/' && !pathname.includes('..') && existsSync(file) && statSync(file).isFile()
    if (!exists) file = join(dist, 'index.html')
    const ext = extname(file)
    const cache = exists && /^\/assets\/.+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/.test(pathname)
      ? 'public, max-age=31536000, immutable' : 'no-cache'
    let body = gzipCache.get(file)
    if (!body) gzipCache.set(file, (body = readFileSync(file)))
    if (ext === '.css' && state.scenario.splitFontOrigin) {
      body = Buffer.from(body.toString().replaceAll('url(/assets/', `url(${originOf(fontServer)}/assets/`))
    }
    send(req, res, 200, {
      'Content-Type': TYPES[ext] ?? 'application/octet-stream', 'Cache-Control': cache,
      // webfont の取得は CORS なので、別オリジンから配るには許可が要る。
      ...(ext === '.woff2' ? { 'Access-Control-Allow-Origin': '*' } : {}),
    }, body, COMPRESSIBLE.has(ext) ? 6 : undefined)
  }

  const handle = (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const { pathname } = url
    if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname)
    if (pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.write(': connected\n\n')
      return
    }
    const kind = /^\/api\/media\/recordings\/\d+\/(thumbnail|file)$/.exec(pathname)?.[1]
    if (kind === 'thumbnail') {
      return sendFile(req, res, url.searchParams.get('size') === 'small' ? media.small : media.poster, 'image/jpeg')
    }
    if (kind === 'file' && url.searchParams.get('track') === null) return sendFile(req, res, media.video, 'video/mp4')
    const key = apiKey(url)
    if (key === undefined || fixtures[key] === undefined) {
      state.unknown.push(req.url)
      return send(req, res, 404, { 'Content-Type': 'application/json' }, Buffer.from('{"error":"not found"}'))
    }
    const { delays = {}, continueCount } = state.scenario
    let value = fixtures[key]
    if (key === 'continue' && continueCount !== undefined) value = value.slice(0, continueCount)
    const timer = setTimeout(() => {
      send(req, res, 200, { 'Content-Type': 'application/json' }, Buffer.from(JSON.stringify(value)), 1)
    }, delays[key] ?? DEFAULT_DELAYS_MS[key])
    res.on('close', () => clearTimeout(timer))
  }
  const originOf = (server) => `http://127.0.0.1:${server.address().port}`
  const server = createServer(handle)
  const fontServer = createServer(handle)
  const servers = [server, fontServer]
  for (const each of servers) {
    await new Promise((resolve, reject) => each.once('error', reject).listen(0, '127.0.0.1', resolve))
  }
  return {
    origin: originOf(server),
    state,
    fixtures,
    close: () => Promise.all(servers.map((each) => new Promise((resolve) => {
      each.close(resolve)
      each.closeAllConnections()
    }))),
  }
}
