import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { brotliDecompressSync } from 'node:zlib'
import { expect, it } from 'vitest'

it('Brotli sidecars decode to the final bytes from the actual Vite build', async () => {
  const root = process.cwd()
  const dir = await mkdtemp(join(tmpdir(), 'rokuban-brotli-build-'))
  try {
    await mkdir(join(dir, '.brotli', 'assets'), { recursive: true })
    await writeFile(join(dir, '.brotli', 'assets', 'stale-Abc12345.js.br'), 'invalid')

    // jsdom やテスト用の NODE_ENV を本番の Vite ビルドに持ち込まない。
    await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      "import { build } from 'vite'; await build({ logLevel: 'silent', build: { outDir: process.argv[1], emptyOutDir: false } })",
      dir,
    ], { cwd: root, env: { ...process.env, NODE_ENV: 'production' }, timeout: 15_000 })

    const privateAssets = join(dir, '.brotli', 'assets')
    const sidecars = await readdir(privateAssets)
    expect(sidecars.some((name) => /^index-.+\.js\.br$/.test(name))).toBe(true)
    expect(sidecars.some((name) => /^index-.+\.css\.br$/.test(name))).toBe(true)
    expect((await readdir(join(dir, 'assets'))).some((name) => name.endsWith('.br'))).toBe(false)
    for (const name of sidecars.filter((name) => name !== 'stale-Abc12345.js.br')) {
      const compressed = await readFile(join(privateAssets, name))
      const original = await readFile(join(dir, 'assets', name.slice(0, -3)))
      expect(brotliDecompressSync(compressed).equals(original), name).toBe(true)
    }
    expect(sidecars).not.toContain('stale-Abc12345.js.br')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20_000)
