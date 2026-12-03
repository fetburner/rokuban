#!/usr/bin/env node

// Build-time only: derive the WASM target's external crate closure and full
// license texts from the locked, pinned source checkout.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const [sourceArg, outputArg] = process.argv.slice(2)
if (!sourceArg || !outputArg) throw new Error('usage: write-rust-licenses.mjs <checkout> <output.json>')
const source = resolve(sourceArg)
const output = resolve(outputArg)
function run(args) { return execFileSync('cargo', args, { cwd: source, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }) }
const tree = run(['tree', '-p', 'mpeg2toh264-wasm', '--target', 'wasm32-unknown-unknown', '-e', 'normal,no-proc-macro', '--prefix', 'none', '--format', '{p}'])
const selected = new Set()
for (const line of tree.split(/\r?\n/)) {
  const match = /^(.+) v([^\s]+)$/.exec(line.trim())
  if (match) selected.add(match[1] + '@' + match[2])
}
if (selected.size === 0) throw new Error('Cargo tree returned no packages')
const metadata = JSON.parse(run(['metadata', '--locked', '--format-version', '1']))
const packages = new Map(metadata.packages.map((pkg) => [pkg.name + '@' + pkg.version, pkg]))
const allowed = new Set(['MIT', 'Apache-2.0', 'Unicode-3.0'])
const filenames = { MIT: ['LICENSE-MIT', 'MIT-LICENSE', 'LICENSE_MIT'], 'Apache-2.0': ['LICENSE-APACHE', 'APACHE-LICENSE', 'LICENSE_APACHE'], 'Unicode-3.0': ['LICENSE-UNICODE', 'UNICODE-LICENSE', 'LICENSE_UNICODE'] }
const rows = []
const texts = new Map()
for (const key of [...selected].sort((a, b) => a.localeCompare(b))) {
  const pkg = packages.get(key)
  if (!pkg) throw new Error('Cargo metadata omitted package ' + key)
  // The player's MIT license covers the two mpeg2toh264 workspace crates.
  if (!pkg.source) continue
  if (!pkg.license) throw new Error('Missing SPDX license expression: ' + key)
  const ids = [...new Set(pkg.license.match(/[A-Za-z0-9.-]+/g) || [])].filter((x) => !['AND', 'OR', 'WITH'].includes(x)).sort()
  if (!ids.length || ids.some((id) => !allowed.has(id))) throw new Error('Unexpected license expression for ' + key + ': ' + pkg.license)
  const dir = dirname(pkg.manifest_path)
  const files = readdirSync(dir)
  for (const id of ids) {
    if (texts.has(id)) continue
    const file = filenames[id].find((name) => files.includes(name))
    if (!file) throw new Error('Missing full ' + id + ' license text for ' + key)
    const text = readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n').trimEnd()
    if (!text) throw new Error('Empty license text ' + file)
    texts.set(id, text)
  }
  rows.push({ name: pkg.name, version: pkg.version, license: pkg.license, licenseIds: ids })
}
const manifest = { schemaVersion: 1, sourceCommit: run(['rev-parse', 'HEAD']).trim(), packages: rows, licenses: [...texts].sort(([a], [b]) => a.localeCompare(b)).map(([id, text]) => ({ id, text })) }
writeFileSync(output, JSON.stringify(manifest, null, 2) + '\n')
