import { describe, expect, it } from 'vitest'
import { isScreenAPI, markdown, nearestRank, stats, summarizeBrowser } from './common-paths-protocol.mjs'

describe('common paths', () => {
  it('waits for the screen API, but not for SSE or media', () => {
    expect(isScreenAPI('http://127.0.0.1:1/api/recordings?status=finished')).toBe(true)
    expect(isScreenAPI('http://127.0.0.1:1/api/events')).toBe(false)
    expect(isScreenAPI('http://127.0.0.1:1/api/media/recordings/1/thumbnail')).toBe(false)
    expect(isScreenAPI('http://127.0.0.1:1/assets/index.js')).toBe(false)
  })

  it('summarizes samples with the nearest rank', () => {
    expect(nearestRank([1, 2, 3, 4], 0.5)).toBe(2)
    expect(nearestRank([1, 2, 3, 4], 0.95)).toBe(4)
    expect(stats([30.04, 10, 20])).toEqual({ n: 3, p50: 20, p95: 30, max: 30 })
    expect(() => stats([])).toThrow(/no samples/)
  })

  it('groups browser samples by device, screen and kind', () => {
    const rows = [
      { device: 'desktop', screen: 'home', kind: 'reload', ms: 100 },
      { device: 'desktop', screen: 'home', kind: 'reload', ms: 300 },
      { device: 'mobile', screen: 'home', kind: 'reload', ms: 50 },
    ]
    const summary = summarizeBrowser(rows)
    expect(summary).toEqual([
      { device: 'desktop', screen: 'home', kind: 'reload', n: 2, p50: 100, p95: 300, max: 300 },
      { device: 'mobile', screen: 'home', kind: 'reload', n: 1, p50: 50, p95: 50, max: 50 },
    ])
    const report = markdown(summary, [{ screen: 'home', path: '/api/breakers', n: 30, p50: 1.2, p95: 2, max: 3, bytes: 2 }])
    expect(report).toContain('| desktop | home | reload | 100 | 300 | 300 | 2 |')
    expect(report).toContain('| home | `/api/breakers` | 1.2 | 2 | 3 | 2 |')
  })
})
