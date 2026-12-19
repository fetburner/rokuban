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

/** summarizeBrowser は、（比べる版があれば版と）端末・画面・種類ごとに ms をまとめる。 */
export function summarizeBrowser(rows) {
  const groups = Object.groupBy(rows, (row) => `${row.variant ?? ''}\t${row.device}\t${row.screen}\t${row.kind}`)
  return Object.entries(groups).map(([key, items]) => {
    const [variant, device, screen, kind] = key.split('\t')
    return { ...(variant ? { variant } : {}), device, screen, kind, ...stats(items.map((item) => item.ms)) }
  })
}

/** compareMarkdown は、base と change の中央値を端末・画面・種類ごとに並べ、差（change − base）を出す。 */
export function compareMarkdown(browser, commits) {
  const lines = ['## よく使う場面の速さの比較（回線を絞らない、交互に測った壁時計の中央値 ms）', '',
    `base \`${commits.base.slice(0, 12)}\`、change \`${commits.change.slice(0, 12)}\``, '',
    '| 端末 | 画面 | 種類 | base | change | 差 | 回数 |', '|---|---|---|---:|---:|---:|---|']
  const find = (variant, row) => browser.find((item) => item.variant === variant && item.device === row.device &&
    item.screen === row.screen && item.kind === row.kind)
  for (const row of browser.filter((item) => item.variant === 'base')) {
    const change = find('change', row)
    const diff = change ? Math.round((change.p50 - row.p50) * 10) / 10 : ''
    lines.push(`| ${row.device} | ${row.screen} | ${row.kind} | ${row.p50} | ${change?.p50 ?? ''} | ${diff} | ${row.n}/${change?.n ?? 0} |`)
  }
  return lines.join('\n') + '\n'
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


/**
 * profileSelfTimes は、CDP の Profiler.stop が返す CPU プロファイルから、関数ごとの自己時間（ms）を数える。
 * 関数は「名前@ファイル名:行:列」（行と列は 1 始まり）で区別する。本番のバンドルは圧縮されているので、
 * 位置は同じコミットを sourcemap 付きでビルドして元のソースへ戻す。
 */
export function profileSelfTimes(profile) {
  const keys = new Map(profile.nodes.map((node) => {
    const { functionName, url, lineNumber, columnNumber } = node.callFrame
    const file = url ? url.slice(url.lastIndexOf('/') + 1) : ''
    const name = functionName || '(anonymous)'
    return [node.id, file ? `${name}@${file}:${lineNumber + 1}:${columnNumber + 1}` : name]
  }))
  const times = new Map()
  profile.samples.forEach((id, index) => {
    const key = keys.get(id)
    // timeDeltas[i] は i 番目の標本の直前からの経過なので、i 番目の標本の時間は次の差分で数える。
    const delta = (profile.timeDeltas[index + 1] ?? 0) / 1000
    times.set(key, (times.get(key) ?? 0) + delta)
  })
  return times
}

/** bySource は、profileSelfTimes の結果をファイルごと（ファイルの無い (program) などはその名前）にまとめる。 */
export function bySource(times) {
  const sums = new Map()
  for (const [key, ms] of times) {
    const at = key.lastIndexOf('@')
    const source = at < 0 ? key : key.slice(at + 1).replace(/:\d+:\d+$/, '')
    sums.set(source, (sums.get(source) ?? 0) + ms)
  }
  return sums
}

/**
 * traceSelfTimes は、Chrome のトレースの完了イベント（ph が X）から、描画のスレッド（CrRendererMain）の
 * イベント名ごとの自己時間（ms）を数える。入れ子の子の時間は親から引く。
 */
export function traceSelfTimes(events) {
  const main = new Set(events.filter((event) => event.ph === 'M' && event.name === 'thread_name' &&
    event.args?.name === 'CrRendererMain').map((event) => `${event.pid}:${event.tid}`))
  const byThread = Object.groupBy(events.filter((event) => event.ph === 'X' && main.has(`${event.pid}:${event.tid}`) &&
    Number.isFinite(event.dur)), (event) => `${event.pid}:${event.tid}`)
  const times = new Map()
  for (const list of Object.values(byThread)) {
    list.sort((a, b) => a.ts - b.ts || b.dur - a.dur)
    const stack = []
    const close = (event) => times.set(event.name, (times.get(event.name) ?? 0) + event.self / 1000)
    for (const event of list) {
      while (stack.length && stack.at(-1).ts + stack.at(-1).dur <= event.ts) close(stack.pop())
      const item = { name: event.name, ts: event.ts, dur: event.dur, self: event.dur }
      if (stack.length) stack.at(-1).self -= Math.min(event.dur, stack.at(-1).ts + stack.at(-1).dur - event.ts)
      stack.push(item)
    }
    while (stack.length) close(stack.pop())
  }
  return times
}

/** top は Map を値の大きい順に n 件、[キー, 値を 1 回あたりに割って丸めた ms] で返す。 */
export function top(times, n, rounds = 1) {
  return [...times].sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([key, ms]) => [key, Math.round((ms / rounds) * 10) / 10])
}
