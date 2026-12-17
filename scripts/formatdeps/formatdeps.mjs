#!/usr/bin/env node
// 放送形式（原本のコンテナ・放送種別・コーデック・供給元・品質・視聴）への依存を、
// 固定した commit から再現可能に数える調査スクリプト。製品にも CI にも組み込まない。
//
// 使い方（README.md も参照）:
//   node scripts/formatdeps/formatdeps.mjs inventory [--commit REV] [--json]
//   node scripts/formatdeps/formatdeps.mjs deps      [--commit REV] [--json]
//   node scripts/formatdeps/formatdeps.mjs cost BASE HEAD [--json]
//
// 作業ツリーではなく git の blob を読むので、同じ commit なら誰が回しても同じ結果になる。
// 依存は Node の標準ライブラリと git だけ（go list はモジュール取得を要するので使わない）。

import { execFileSync } from 'node:child_process';
import path from 'node:path';

export const MODULE = 'github.com/fetburner/rokuban';

// 調べる範囲。生成物は数えるが generated として分ける。
const SCOPE = [/^internal\//, /^cmd\//, /^web\/src\//, /^openapi\.yaml$/];
const TEXT_EXT = /\.(go|sql|ts|tsx|mjs|js|yaml|yml)$/;

// 検出パターン。分類記号は判定の分類と同じ:
// F 原本形式 / S 放送種別・サービス同定 / C コーデック・字幕 / A 供給元 API / Q 品質・時刻 / P 視聴能力。
// パターンは候補を拾うだけで、境界内か漏れかは層（LAYERS）と人の読みで決める。
export const PATTERNS = [
  { id: 'ts-packet-size', cat: 'F', re: /\b188\b|\b0x47\b/, only: /\.(go|sql)$/ },
  { id: 'mp2t-mime', cat: 'F', re: /video\/mp2t/i },
  { id: 'ts-extension', cat: 'F', re: /\.m2ts\b|["'`]\.ts["'`]|\bm2ts\b/i },
  { id: 'mpegts-demuxer', cat: 'F', re: /\bmpegts\b/i },
  { id: 'ts-identifier', cat: 'F', re: /\b(?:ts_?scans?|tsscan|tsstat|TsScan|TSScan|Mpeg2Ts\w*|mpeg2ts\w*|recording_ts|RecordingTS\w*|use-ts-session|useTsSession|ts-player)\b/i },
  { id: 'psi-pid-cc', cat: 'Q', re: /\b(?:PID|Pid|pids?|PAT|PMT|TEI|tei|continuity|cc_?errors?|CCErrors?|ccErrors?|stream_type|StreamType)\b/ },
  { id: 'drop-stats', cat: 'Q', re: /\bdrop_?stats?\b|\bDropStats?\b|\bdropStats?\b|\bdrops?_?count\b/i },
  { id: 'pcr-pts', cat: 'Q', re: /\b(?:PCR|pcr|PTS|pts|DTS|TOT|TDT)\b/ },
  { id: 'channel-type', cat: 'S', re: /["'`](?:GR|BS|CS|SKY|BS4K|CS4K)["'`]|\bChannelType\w*\b|\bchannel_type\b|\bchannelType\b/ },
  { id: 'arib-identity', cat: 'S', re: /\b(?:network_id|service_id|event_id|NetworkID|ServiceID|EventID|networkId|serviceId|eventId)\b/ },
  { id: 'codec', cat: 'C', re: /\b(?:mpeg2video|MPEG-?2|h\.?264|libx264|hevc|HEVC|h\.?265|aac_latm|HLG)\b/i },
  { id: 'arib-caption', cat: 'C', re: /\b(?:aribb24|libaribcaption|arib_caption|ARIB)\b/i },
  { id: 'interlace', cat: 'C', re: /\b(?:yadif|bwdif|deinterlace\w*|interlace\w*|mesa-deint)\b/i },
  { id: 'mirakc', cat: 'A', re: /\bmirakc\b/i },
  { id: 'ts-player', cat: 'P', re: /\b(?:mpeg2toh264|Mpeg2TsPlayer|ManagedMediaSource|canPlayType|playbackUrl)\b/ },
];

// 層の判定基準。第二形式を足すときに「触ってよい」か「触ってはいけない」かの権威はここにある。
// 上から順に最初に当てはまったものを採る。glob は ** と * だけを解釈する。
//   adapter  : 形式・供給元に固有の実装。第二形式の追加はここに新しい実装を足して済ませる
//   wiring   : 組み立て（ロール・依存注入・テスト補助・契約テストの枠）
//   test     : テストコード
//   generated: 生成物（生成元を変えたときだけ変わる）
//   frozen   : 第二形式の追加で変更を許さない共通層（予約・状態遷移・転送・削除ポリシー・ジョブ制御）
//   common   : その他の共通層。変更には漏れの根拠と是正案の記録を要する
export const LAYERS = [
  ['generated', ['internal/db/sqlcgen/**', 'internal/api/gen.go', 'web/src/api/**']],
  ['test', ['**/*_test.go', '**/*.test.ts', '**/*.test.tsx', 'web/src/test/**', 'internal/testutil/**', 'internal/testexec/**', 'internal/mysqltest/**', 'internal/db/dbtest/**', 'internal/store/contracttest/**']],
  ['wiring', ['cmd/**', 'internal/role/**', 'internal/worker/riverbind/**', 'internal/mirakc/conformance/**', 'internal/mirakc/mirakctest/**', 'internal/streamer/conformance/**']],
  ['adapter', [
    'internal/mirakc/**',
    'internal/tsstat/**',
    'internal/tsscan/**',
    'internal/streamer/recording_ts.go',
    'web/src/lib/use-ts-session.ts',
    'web/src/lib/deinterlace.ts',
    'web/src/lib/captions.ts',
  ]],
  ['frozen', [
    'internal/reservation/**',
    'internal/ruler/**',
    'internal/reconciler/**',
    'internal/schedulesync/**',
    'internal/breaker/**',
    'internal/watcher/**',
    'internal/ingest/**',
    'internal/storagemaint/**',
    'internal/jobs/**',
    'internal/jobq/**',
    'internal/db/migrations/**',
    'internal/mysqldb/migrations/**',
  ]],
  ['docs', ['docs/**', '**/*.md']],
  ['common', ['**']],
];

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      // "**/" は 0 個以上のディレクトリ、末尾の "**" は残り全部
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') {
      re += '[^/]*';
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

const COMPILED = LAYERS.map(([name, globs]) => [name, globs.map(globToRegExp)]);

export function layerOf(file) {
  for (const [name, res] of COMPILED) if (res.some((r) => r.test(file))) return name;
  return 'common';
}

// 数える単位。web は先頭 3 階層、最上位のファイルはファイル自身、それ以外はディレクトリ
// （Go ならパッケージ、SQL ならクエリ・マイグレーションの置き場）。
export function unitOf(file) {
  if (file.startsWith('web/src/')) return file.split('/').slice(0, 3).join('/');
  if (!file.includes('/')) return file;
  return path.posix.dirname(file);
}

function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 30, ...opts });
}

export function resolveCommit(rev) {
  return git(['rev-parse', '--verify', `${rev}^{commit}`]).trim();
}

export function listFiles(commit) {
  return git(['ls-tree', '-r', '--name-only', '-z', commit])
    .split('\0')
    .filter((f) => f && SCOPE.some((r) => r.test(f)) && TEXT_EXT.test(f));
}

// git cat-file --batch で blob をまとめて読む（ファイル数ぶん git を起動しない）。
export function readBlobs(commit, files) {
  const input = files.map((f) => `${commit}:${f}`).join('\n') + '\n';
  const buf = execFileSync('git', ['cat-file', '--batch'], { input, maxBuffer: 1 << 30 });
  const out = new Map();
  let off = 0;
  for (const f of files) {
    const nl = buf.indexOf(0x0a, off);
    const header = buf.subarray(off, nl).toString();
    const size = Number(header.split(' ')[2]);
    out.set(f, buf.subarray(nl + 1, nl + 1 + size).toString('utf8'));
    off = nl + 1 + size + 1;
  }
  return out;
}

export function isGenerated(text) {
  return /^\/\/ Code generated .* DO NOT EDIT\.$/m.test(text.slice(0, 2000));
}

export function scan(files, blobs) {
  const hits = [];
  for (const f of files) {
    const text = blobs.get(f);
    const generated = isGenerated(text);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const p of PATTERNS) {
        if (p.only && !p.only.test(f)) continue;
        if (!p.re.test(line)) continue;
        hits.push({
          path: f,
          line: i + 1,
          cat: p.cat,
          pattern: p.id,
          layer: generated ? 'generated' : layerOf(f),
          unit: unitOf(f),
          text: line.trim().slice(0, 160),
        });
      }
    }
  }
  return hits;
}

// Go の import を読む。build 制約は //go:build 行をそのまま残し、評価はしない
// （タグ付きファイルの依存を落とさないため。タグ別の差は tags 列で見る）。
export function parseGoFile(text) {
  const tags = (text.match(/^\/\/go:build (.+)$/m) || [])[1] || '';
  const imports = [];
  const block = text.match(/^import \(([\s\S]*?)^\)/m);
  const add = (s) => { const m = s.match(/"([^"]+)"/); if (m) imports.push(m[1]); };
  if (block) block[1].split('\n').forEach(add);
  for (const m of text.matchAll(/^import\s+(?:[\w.]+\s+)?("[^"]+")/gm)) add(m[1]);
  return { tags, imports };
}

export function importGraph(files, blobs) {
  const edges = [];
  for (const f of files) {
    if (!f.endsWith('.go')) continue;
    const text = blobs.get(f);
    if (isGenerated(text)) continue;
    const { tags, imports } = parseGoFile(text);
    const from = path.posix.dirname(f);
    for (const imp of imports) {
      if (!imp.startsWith(`${MODULE}/`)) continue;
      const to = imp.slice(MODULE.length + 1);
      if (to === from) continue;
      edges.push({ from, to, file: f, test: f.endsWith('_test.go'), tags });
    }
  }
  return edges;
}

// 依存方向: adapter のパッケージを import している側を、層ごとにまとめる。
// common / frozen から adapter への辺が「共通層への漏れ」の候補になる。
export function dependencyDirection(edges) {
  const adapterPkgs = new Set(edges.map((e) => e.to).filter((p) => layerOf(`${p}/x.go`) === 'adapter'));
  const rows = new Map();
  for (const e of edges) {
    if (!adapterPkgs.has(e.to)) continue;
    const fromLayer = e.test ? 'test' : layerOf(e.file);
    const key = `${e.to}\t${e.from}\t${fromLayer}\t${e.tags}`;
    rows.set(key, (rows.get(key) || 0) + 1);
  }
  return [...rows.entries()].map(([k, files]) => {
    const [to, from, fromLayer, tags] = k.split('\t');
    return { to, from, fromLayer, tags, files };
  }).sort((a, b) => a.to.localeCompare(b.to) || a.from.localeCompare(b.from));
}

// 変更コスト: BASE..HEAD の変更ファイルを層に振り、ファイル数・単位数を数える。
// frozen が 1 件でもあれば「許さない変更」、common は根拠の記録が要る変更として出す。
export function changeCost(changed, newEdges = []) {
  const byLayer = {};
  for (const { status, file } of changed) {
    const layer = layerOf(file);
    byLayer[layer] ??= { files: [], units: new Set() };
    byLayer[layer].files.push(`${status}\t${file}`);
    byLayer[layer].units.add(unitOf(file));
  }
  const summary = Object.fromEntries(Object.entries(byLayer).map(([k, v]) => [k, { files: v.files.length, units: v.units.size, list: v.files }]));
  const leakingEdges = newEdges.filter((e) => ['common', 'frozen'].includes(layerOf(e.file)) && layerOf(`${e.to}/x.go`) === 'adapter');
  return {
    summary,
    frozenTouched: (summary.frozen?.files ?? 0) > 0,
    commonTouched: (summary.common?.files ?? 0) > 0,
    newEdgesIntoAdapter: leakingEdges,
  };
}

function diffNames(base, head) {
  return git(['diff', '--name-status', '--no-renames', '-z', `${base}..${head}`])
    .split('\0').filter(Boolean)
    .reduce((acc, tok, i, arr) => (i % 2 === 0 ? acc.concat({ status: tok, file: arr[i + 1] }) : acc), []);
}

function edgesAt(commit) {
  const files = listFiles(commit).filter((f) => f.endsWith('.go'));
  return importGraph(files, readBlobs(commit, files));
}

function addedEdges(before, after) {
  const key = (e) => `${e.from}->${e.to}:${e.test}`;
  const seen = new Set(before.map(key));
  return after.filter((e) => !seen.has(key(e)));
}

function summarizeInventory(hits) {
  const t = new Map();
  for (const h of hits) {
    const k = `${h.unit}\t${h.layer}\t${h.cat}`;
    t.set(k, (t.get(k) || 0) + 1);
  }
  return [...t.entries()].map(([k, n]) => k.split('\t').concat(String(n)))
    .sort((a, b) => a[0].localeCompare(b[0]) || a[2].localeCompare(b[2]));
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const json = rest.includes('--json');
  const opt = (name, def) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : def; };
  const pos = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1] === '--commit'));
  const out = (obj, tsv) => process.stdout.write(json ? `${JSON.stringify(obj, null, 2)}\n` : tsv());

  if (cmd === 'inventory') {
    const commit = resolveCommit(opt('--commit', 'HEAD'));
    const files = listFiles(commit);
    const hits = scan(files, readBlobs(commit, files));
    out({ commit, patterns: PATTERNS.map((p) => ({ id: p.id, cat: p.cat, re: String(p.re) })), hits }, () =>
      `# commit ${commit}\n# unit\tlayer\tcat\thits\n${summarizeInventory(hits).map((r) => r.join('\t')).join('\n')}\n`
      + `# path:line\tcat\tpattern\tlayer\ttext\n${hits.map((h) => `${h.path}:${h.line}\t${h.cat}\t${h.pattern}\t${h.layer}\t${h.text}`).join('\n')}\n`);
    return 0;
  }
  if (cmd === 'deps') {
    const commit = resolveCommit(opt('--commit', 'HEAD'));
    const rows = dependencyDirection(edgesAt(commit));
    out({ commit, rows }, () => `# commit ${commit}\n# adapter\timported-by\tlayer\tbuild-tags\tfiles\n${rows.map((r) => [r.to, r.from, r.fromLayer, r.tags || '-', r.files].join('\t')).join('\n')}\n`);
    return 0;
  }
  if (cmd === 'cost') {
    const [base, head] = pos.map(resolveCommit);
    if (!base || !head) { process.stderr.write('usage: cost BASE HEAD\n'); return 2; }
    const res = changeCost(diffNames(base, head), addedEdges(edgesAt(base), edgesAt(head)));
    out({ base, head, ...res }, () => {
      const lines = [`# ${base}..${head}`, '# layer\tfiles\tunits'];
      for (const [k, v] of Object.entries(res.summary)) lines.push(`${k}\t${v.files}\t${v.units}`);
      lines.push(`# frozen touched: ${res.frozenTouched}`, `# common touched: ${res.commonTouched}`,
        `# new non-test edges from common/frozen into adapter: ${res.newEdgesIntoAdapter.length}`);
      for (const e of res.newEdgesIntoAdapter) lines.push(`${e.file}\t-> ${e.to}`);
      for (const [k, v] of Object.entries(res.summary)) if (k === 'frozen' || k === 'common') lines.push(`# ${k}`, ...v.list);
      return `${lines.join('\n')}\n`;
    });
    return res.frozenTouched ? 1 : 0;
  }
  process.stderr.write('usage: formatdeps.mjs inventory|deps [--commit REV] [--json] | cost BASE HEAD [--json]\n');
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2));
