// common-paths.mjs の集計と判定。ブラウザや Lighthouse に依存しないので、web の通常のテストで確かめる。
import assert from 'node:assert/strict'

/** API の要求のうち、画面の準備を待たないもの。SSE は開いたままで、媒体は画像と動画である。 */
export function isScreenAPI(url) {
  const { pathname } = new URL(url)
  return pathname.startsWith('/api/') && pathname !== '/api/events' && !pathname.startsWith('/api/media/')
}

/** nearestRank は整列済みの標本から最近順位法で p 分位を返す。 */
export function nearestRank(sorted, p) {
  assert.ok(sorted.length > 0, 'no samples')
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}

/** stats は ms の標本を中央値・p95・最大にまとめる。 */
export function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const round = (value) => Math.round(value * 10) / 10
  return { n: sorted.length, p50: round(nearestRank(sorted, 0.5)), p95: round(nearestRank(sorted, 0.95)), max: round(sorted.at(-1)) }
}

/** summarizeBrowser は、端末・画面・種類ごとに ms をまとめる。 */
export function summarizeBrowser(rows) {
  const groups = Object.groupBy(rows, (row) => `${row.device}\t${row.screen}\t${row.kind}`)
  return Object.entries(groups).map(([key, items]) => {
    const [device, screen, kind] = key.split('\t')
    return { device, screen, kind, ...stats(items.map((item) => item.ms)) }
  })
}

/** markdown は、結果を GitHub の概要に貼る表にする。 */
export function markdown(browser, api) {
  const lines = ['## よく使う場面の速さ（回線を絞らない、壁時計の観測）', '',
    '| 端末 | 画面 | 種類 | 中央値 ms | p95 ms | 最大 ms | 回数 |', '|---|---|---|---:|---:|---:|---:|']
  for (const row of browser) lines.push(`| ${row.device} | ${row.screen} | ${row.kind} | ${row.p50} | ${row.p95} | ${row.max} | ${row.n} |`)
  lines.push('', '| 画面 | API | 中央値 ms | p95 ms | 最大 ms | 応答 bytes |', '|---|---|---:|---:|---:|---:|')
  for (const row of api) lines.push(`| ${row.screen} | \`${row.path}\` | ${row.p50} | ${row.p95} | ${row.max} | ${row.bytes} |`)
  return lines.join('\n') + '\n'
}

