import { describe, expect, it } from 'vitest'
import {
  bySource, compareMarkdown, isScreenAPI, markdown, nearestRank, profileSelfTimes, stats, summarizeBrowser, top, traceSelfTimes,
} from './common-paths-protocol.mjs'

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

  it('counts self time per function from a CPU profile', () => {
    const frame = (functionName, url, lineNumber = 0, columnNumber = 0) => ({ functionName, url, lineNumber, columnNumber })
    const profile = {
      nodes: [
        { id: 1, callFrame: frame('(root)', '') },
        { id: 2, callFrame: frame('render', 'http://127.0.0.1:1/assets/index-abc.js', 0, 41) },
        { id: 3, callFrame: frame('', 'http://127.0.0.1:1/assets/recordings-def.js', 9, 0) },
        { id: 4, callFrame: frame('(garbage collector)', '') },
      ],
      samples: [2, 3, 2, 4, 2],
      timeDeltas: [0, 1000, 2000, 500, 1500],
    }
    const times = profileSelfTimes(profile)
    expect(Object.fromEntries(times)).toEqual({
      'render@index-abc.js:1:42': 1 + 0.5 + 0,
      '(anonymous)@recordings-def.js:10:1': 2,
      '(garbage collector)': 1.5,
    })
    expect(Object.fromEntries(bySource(times))).toEqual({ 'index-abc.js': 1.5, 'recordings-def.js': 2, '(garbage collector)': 1.5 })
    expect(top(times, 1, 2)).toEqual([['(anonymous)@recordings-def.js:10:1', 1]])
    expect(top(new Map([['a', 1], ['b', 3.333]]), 5, 2)).toEqual([['b', 1.7], ['a', 0.5]])
  })

  it('counts self time per trace event on the renderer main thread', () => {
    const events = [
      { ph: 'M', name: 'thread_name', pid: 1, tid: 10, args: { name: 'CrRendererMain' } },
      { ph: 'M', name: 'thread_name', pid: 1, tid: 11, args: { name: 'Compositor' } },
      { ph: 'X', name: 'RunTask', pid: 1, tid: 10, ts: 0, dur: 10_000 },
      { ph: 'X', name: 'FunctionCall', pid: 1, tid: 10, ts: 1_000, dur: 6_000 },
      { ph: 'X', name: 'Layout', pid: 1, tid: 10, ts: 2_000, dur: 2_000 },
      { ph: 'X', name: 'Paint', pid: 1, tid: 10, ts: 8_000, dur: 1_000 },
      { ph: 'X', name: 'RunTask', pid: 1, tid: 11, ts: 0, dur: 50_000 },
      { ph: 'B', name: 'Ignored', pid: 1, tid: 10, ts: 0 },
    ]
    expect(Object.fromEntries(traceSelfTimes(events))).toEqual({ RunTask: 3, FunctionCall: 4, Layout: 2, Paint: 1 })
  })

  it('compares the medians of base and change', () => {
    const rows = [
      { variant: 'base', device: 'mobile', screen: 'recordings', kind: 'reload', ms: 200 },
      { variant: 'change', device: 'mobile', screen: 'recordings', kind: 'reload', ms: 150.25 },
      { variant: 'base', device: 'mobile', screen: 'recordings', kind: 'reload', ms: 220 },
      { variant: 'change', device: 'mobile', screen: 'recordings', kind: 'reload', ms: 160 },
    ]
    const summary = summarizeBrowser(rows)
    expect(summary.map((row) => [row.variant, row.p50, row.n])).toEqual([['base', 200, 2], ['change', 150.3, 2]])
    const report = compareMarkdown(summary, { base: 'a'.repeat(40), change: 'b'.repeat(40) })
    expect(report).toContain('| mobile | recordings | reload | 200 | 150.3 | -49.7 | 2/2 |')
    expect(report).toContain('base `aaaaaaaaaaaa`')
  })
})
