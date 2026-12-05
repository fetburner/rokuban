// フェイクの mirakc。中継（internal/streamer の Stream）が呼ぶのは
// `GET /api/services/{id}/stream?decode=1` だけなので、それだけを返す
// （internal/mirakc/client.go の StreamService）。
//
// TS を平均ビットレートで実時間に送り出す（バイト b は t0 + b/rate で出す）。
// 送出時刻の記録は**遅延線の手前**の時刻（tPreMs）、実際の書き出しはそのDでの後
// （writeAt = tPreMs + D*1000）。測定値は「手前の時刻から画面に出るまで」なので、
// D を入れると測定値がちょうど D 秒増える（測り方の検査）。
import { createServer } from 'node:http'
import { open } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * startFakeMirakc は TS を配るサーバーを起動する。`streams` は要求ごとの記録
 * （chunks は start/end（バイト、end は排他）と tPreMs を昇順に持つ）。
 */
export async function startFakeMirakc({ tsPath, sizeBytes, durationSec, delayLineSeconds = 0, chunkBytes = 16_384, port = 0 }) {
  const rate = sizeBytes / durationSec
  const streams = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake.invalid')
    if (!/^\/api\/services\/\d+\/stream$/.test(url.pathname) || url.searchParams.get('decode') !== '1') {
      res.writeHead(404).end()
      return
    }
    const record = { path: url.pathname, t0Ms: Date.now(), chunks: [], aborted: false }
    streams.push(record)
    res.writeHead(200, { 'Content-Type': 'video/MP2T', 'Cache-Control': 'no-store' })
    const queue = []
    let producerDone = false
    let wake = null
    res.on('close', () => { record.aborted = true; wake?.() })

    const file = await open(tsPath, 'r')
    const notify = () => { const w = wake; wake = null; w?.() }
    // 生産: 平均レートで読み、読み終えた時刻を遅延線の手前として記録する
    const producer = (async () => {
      try {
        for (let start = 0; start < sizeBytes && !record.aborted; start += chunkBytes) {
          const end = Math.min(sizeBytes, start + chunkBytes)
          await sleep(Math.max(0, record.t0Ms + (end / rate) * 1000 - Date.now()))
          if (record.aborted) break
          const buf = Buffer.alloc(end - start)
          await file.read(buf, 0, buf.length, start)
          const tPreMs = Date.now()
          record.chunks.push({ start, end, tPreMs })
          queue.push({ buf, writeAt: tPreMs + delayLineSeconds * 1000 })
          notify()
        }
      } finally {
        producerDone = true
        notify()
      }
    })()
    // 送出: 遅延線の出口で書く。切断されたら読み取りも止める。
    try {
      for (;;) {
        if (queue.length === 0) {
          if (producerDone || record.aborted) break
          await new Promise((resolve) => { wake = resolve })
          continue
        }
        const item = queue.shift()
        await sleep(Math.max(0, item.writeAt - Date.now()))
        if (record.aborted) break
        if (!res.write(item.buf)) {
          await new Promise((resolve) => res.once('drain', resolve).once('close', resolve))
        }
      }
      if (!record.aborted) res.end()
    } finally {
      record.aborted = true
      await producer
      await file.close()
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  const { port: bound } = server.address()
  return {
    port: bound,
    url: `http://127.0.0.1:${bound}`,
    streams,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

/**
 * sendTimeMs は、バイト位置 byte が手前の時刻でいつ読まれたか（tPreMs）を返す。
 * 記録に無ければ null。
 */
export function sendTimeMs(record, byte) {
  const chunks = record.chunks
  let lo = 0
  let hi = chunks.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const c = chunks[mid]
    if (byte < c.start) hi = mid - 1
    else if (byte >= c.end) lo = mid + 1
    else return c.tPreMs
  }
  return null
}
