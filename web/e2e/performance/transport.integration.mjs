import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { launchTLSProxy, verifyTLSProxy } from './transport.mjs'

test('same TLS loopback front door preserves decoded bytes, Range and unbuffered SSE in both protocols', { skip: process.platform !== 'linux' }, async () => {
  const work = await mkdtemp(join(tmpdir(), 'transport-test-'))
  const cleanups = []
  const streams = new Set()
  const html = '<!doctype html><link rel="stylesheet" href="/assets/test.css"><script type="module" src="/assets/test.js"></script>'
  const script = 'window.fixture = true'
  const epg = JSON.stringify([{ programId: 2, name: '雲の向こうへ' }])
  const movie = Buffer.alloc(1024, 67), encoded = '/api/fixture/movie'
  const hash = (data) => createHash('sha256').update(data).digest('hex')
  const upstream = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1')
    const asset = (body, type) => {
      res.setHeader('content-encoding', 'gzip')
      res.setHeader('content-type', type)
      res.setHeader('cache-control', 'public, max-age=900')
      res.end(gzipSync(body))
    }
    switch (pathname) {
      case '/programs': return asset(html, 'text/html')
      case '/assets/test.js': return asset(script, 'text/javascript')
      case '/assets/test.css': return asset('html{color:red}', 'text/css')
      case '/api/recordings': return res.end(JSON.stringify([{ id: 1, media: { encoded: [{ profile: 'fixture-1080p', url: encoded }] } }]))
      case '/api/sites/default/programs': {
        if (req.headers['accept-encoding']?.includes('gzip')) {
          res.setHeader('content-encoding', 'gzip')
          return res.end(gzipSync(epg))
        }
        return res.end(epg)
      }
      case encoded:
        assert.equal(req.headers.range, 'bytes=0-1023')
        res.writeHead(206, { 'content-range': 'bytes 0-1023/4096', 'content-length': '1024' })
        return res.end(movie)
      case '/api/events':
        streams.add(res)
        res.once('close', () => streams.delete(res))
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        return res.write(': subscribed\n\n')
      default: return res.end('ready')
    }
  })
  try {
    await new Promise((res, rej) => upstream.once('error', rej).listen(0, '127.0.0.1', res))
    const origin = 'http://127.0.0.1:' + upstream.address().port
    const proxy = await launchTLSProxy({ origin, work, cleanups })
    const proof = await verifyTLSProxy(proxy, { origin, anchor: '2026-12-05T10:30:00Z',
      bundle: { scriptURL: origin + '/assets/test.js', indexSha256: hash(html), scriptSha256: hash(script) },
      notifyRecordings: async () => { for (const stream of streams) stream.write('event: recordings\ndata: {}\n\n') },
    })
    assert.equal(proof.untrustedRejected, true)
    assert.equal(proof.results.h2.range.bytes, 1024)
    assert.equal(proof.results['http/1.1'].sse, 'recordings')
    await assert.rejects(() => launchTLSProxy({ origin:'http://127.0.0.2:9', work, cleanups }), /loopback origin/)
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
    upstream.closeAllConnections()
    await new Promise(res => upstream.close(res))
    await rm(work, { recursive: true, force: true })
  }
})
