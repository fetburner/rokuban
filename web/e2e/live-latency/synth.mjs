// 合成の放送風 TS（MPEG-2 1440x1080 インターレース 29.97fps・GOP 15・B あり・AAC 48kHz・
// 約 17.5Mbps の CBR）を作り、ffprobe の packet index（フレーム番号 → バイト位置）を書く。
//
// 使い方（web/ で）:
//   node e2e/live-latency/synth.mjs /tmp/e179-latency/synth.ts 660
//
// フレーム番号 N は 2 進の縞（20 bit、各 64px、y=100..259）で画素に描く。縞以外は
// 動きとノイズで変換負荷を寄せる。生成物はリポジトリに置かない（作業ディレクトリ /tmp）。
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)
export const BITS = 20
export const BLOCK_PX = 64
export const STRIPE_Y = 180
// 30000/1001 の 1 フレームあたり秒（ffprobe の pts_time の刻み）
export const FRAME_SECONDS = 1001 / 30000

// 縞の式。カンマは filtergraph のエスケープ（\,）が要る。
const stripe = [
  `if(lt(Y\\,260)*gte(Y\\,100)*lt(X\\,${BITS * BLOCK_PX})`,
  `255*mod(floor(N/pow(2\\,floor(X/${BLOCK_PX})))\\,2)`,
  `128+60*sin((X+3*N)/23)*cos((Y+2*N)/31)+30*sin((X-N)/7))`,
].join('\\,')

/** generate は seconds 秒の合成 TS を out に書く（約 0.9 倍速で encode する）。 */
export async function generate(out, seconds) {
  await exec('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=0x808080:s=1440x1080:r=30000/1001,format=yuv420p',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000',
    '-t', String(seconds),
    // 色差を 128 に固定する。lum だけ書くと色差が残り（実測 182）、縞の黒白が RGB で揃わない。
    '-filter_complex', `[0:v]geq=lum='${stripe}':cb='128':cr='128',setfield=tff[v]`,
    '-map', '[v]', '-map', '1:a',
    '-c:v', 'mpeg2video', '-b:v', '15800k', '-minrate', '15800k', '-maxrate', '15800k',
    '-bufsize', '1835k', '-g', '15', '-bf', '2', '-flags', '+ilme+ildct',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-muxrate', '17500000', '-f', 'mpegts', out,
  ], { maxBuffer: 1 << 26 })
}

/**
 * indexTS は映像 packet の pos・size・pts を ffprobe で読み、フレーム番号 N ごとの
 * バイト範囲を返す。N は最小の pts を 0 とした表示順の番号（生成時の geq の N と一致する）。
 * 結果を `${ts}.index.json` に書く。
 */
export async function indexTS(ts) {
  const [{ stdout: packets }, { stdout: format }] = await Promise.all([
    exec('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time,pos,size',
      '-of', 'compact=p=0:nk=0', ts], { maxBuffer: 1 << 28 }),
    exec('ffprobe', ['-v', 'error', '-show_entries', 'format=size,duration', '-of', 'json', ts]),
  ])
  const rows = packets.trim().split('\n').map((line) => {
    const fields = Object.fromEntries(line.split('|').map((kv) => kv.split('=')))
    return { pts: Number(fields.pts_time), pos: Number(fields.pos), size: Number(fields.size) }
  })
  const ptsMin = Math.min(...rows.map((r) => r.pts))
  const frames = {}
  let duplicates = 0
  for (const r of rows) {
    const n = Math.round((r.pts - ptsMin) / FRAME_SECONDS)
    if (frames[n] !== undefined) { duplicates++; continue }
    frames[n] = [r.pos, r.size]
  }
  const f = JSON.parse(format).format
  const index = {
    sizeBytes: Number(f.size),
    durationSec: Number(f.duration),
    frameCount: Object.keys(frames).length,
    duplicates,
    frames,
  }
  await writeFile(`${ts}.index.json`, JSON.stringify(index))
  return index
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [out, seconds] = process.argv.slice(2)
  await generate(out, Number(seconds))
  const index = await indexTS(out)
  console.log(JSON.stringify({
    out, sizeBytes: index.sizeBytes, durationSec: index.durationSec,
    frameCount: index.frameCount, duplicates: index.duplicates,
  }))
}
