#!/usr/bin/env node

// Build-time only: derive the target WASM's external crate closure and each
// crate's original license files from the locked, pinned source checkout.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const WORKSPACE_CRATES = new Set(['mpeg2toh264', 'mpeg2toh264-wasm'])
export function parseCargoTree(text) {
  const selected = new Set()
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim().replace(/ \(\*\)$/, '')
    if (!s) continue
    const m = /^(\S+) v(\S+)(?: \((.+)\))?$/.exec(s)
    if (!m || (m[3] && !WORKSPACE_CRATES.has(m[1]))) throw new Error('Unexpected cargo tree line: ' + line)
    selected.add(m[1] + '@' + m[2])
  }
  return selected
}

function main() {
  const [sourceArg, outputArg] = process.argv.slice(2)
  if (!sourceArg || !outputArg) throw new Error('usage: write-rust-licenses.mjs <checkout> <output.json>')
  const source = resolve(sourceArg)
  const output = resolve(outputArg)
  function run(command, args) { return execFileSync(command, args, { cwd: source, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }) }
  const tree = run('cargo', ['tree', '--locked', '-p', 'mpeg2toh264-wasm', '--target', 'wasm32-unknown-unknown', '-e', 'normal,no-proc-macro', '--prefix', 'none', '--format', '{p}'])
  const selected = parseCargoTree(tree)
  if (selected.size === 0) throw new Error('Cargo tree returned no packages')
  const metadata = JSON.parse(run('cargo', ['metadata', '--locked', '--format-version', '1']))
  const packages = new Map(metadata.packages.map((pkg) => [pkg.name + '@' + pkg.version, pkg]))
  const filenames = { MIT: ['LICENSE-MIT', 'MIT-LICENSE', 'LICENSE_MIT'], 'Apache-2.0': ['LICENSE-APACHE', 'APACHE-LICENSE', 'LICENSE_APACHE'], 'Unicode-3.0': ['LICENSE-UNICODE', 'UNICODE-LICENSE', 'LICENSE_UNICODE'] }
  const rows = []
  for (const key of [...selected].sort((a, b) => a.localeCompare(b))) {
    const pkg = packages.get(key)
    if (!pkg) throw new Error('Cargo metadata omitted package ' + key)
    // The player's own MIT license covers the two workspace crates.
    if (WORKSPACE_CRATES.has(pkg.name)) continue
    if (pkg.source !== 'registry+https://github.com/rust-lang/crates.io-index') throw new Error('Not from crates.io: ' + key)
    if (!pkg.license) throw new Error('Missing SPDX license expression: ' + key)
    const ids = [...new Set(pkg.license.match(/[A-Za-z0-9.-]+/g) || [])].filter((id) => !['AND', 'OR', 'WITH'].includes(id)).sort()
    if (!ids.length || ids.some((id) => !Object.hasOwn(filenames, id))) throw new Error('Unexpected license expression for ' + key + ': ' + pkg.license)
    const dir = dirname(pkg.manifest_path)
    const files = readdirSync(dir)
    const crateLicenses = ids.map((id) => {
      const preferred = filenames[id].find((name) => files.includes(name))
      const generic = ids.length === 1 ? files.find((name) => /^LICENSE(?:$|[._-])/i.test(name) && !/LICENSE-(?:MIT|APACHE|UNICODE)/i.test(name)) : undefined
      const filename = preferred || generic
      if (!filename) throw new Error('Missing full ' + id + ' license text for ' + key)
      const text = readFileSync(join(dir, filename), 'utf8').replace(/\r\n/g, '\n').trimEnd()
      if (!text) throw new Error('Empty license text ' + filename)
      return { id, filename, text }
    })
    rows.push({ name: pkg.name, version: pkg.version, license: pkg.license, licenses: crateLicenses })
  }
  if (!rows.length) throw new Error('No external WASM crates were found')
  const manifest = { schemaVersion: 1, sourceCommit: run('git', ['rev-parse', 'HEAD']).trim(), packages: rows }
  writeFileSync(output, JSON.stringify(manifest, null, 2) + '\n')
}

if (import.meta.main) main()
