import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { generateCompressedAssets } from './compress-assets.mjs'

test('precompressed assets roundtrip and stay deterministic', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rokuban-assets-'))
  try {
    const extensions = ['.css', '.html', '.js', '.json']
    const sources = extensions.map((extension, index) => [
      path.join(directory, `bundle-${index}${extension}`),
      Buffer.from(`export const rokuban${index} = true;\n`.repeat(1000)),
    ])
    for (const [file, source] of sources) await writeFile(file, source)

    assert.equal(await generateCompressedAssets(directory), extensions.length * 2)
    const encoded = new Map()
    for (const [file, source] of sources) {
      const gzip = await readFile(`${file}.gz`)
      const brotli = await readFile(`${file}.br`)
      assert.deepEqual(gunzipSync(gzip), source, `gzip roundtrip for ${file}`)
      assert.deepEqual(brotliDecompressSync(brotli), source, `Brotli roundtrip for ${file}`)
      encoded.set(file, { gzip, brotli })
    }

    assert.equal(await generateCompressedAssets(directory), extensions.length * 2)
    for (const [file, variants] of encoded) {
      assert.deepEqual(await readFile(`${file}.gz`), variants.gzip, `deterministic gzip for ${file}`)
      assert.deepEqual(await readFile(`${file}.br`), variants.brotli, `deterministic Brotli for ${file}`)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('small and incompressible assets stay unencoded and stale variants are removed', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rokuban-assets-'))
  try {
    const smallPath = path.join(directory, 'small.css')
    const sourcePath = path.join(directory, 'bundle.json')
    const excludedPath = path.join(directory, 'image.png')
    await writeFile(smallPath, 'a'.repeat(255))

    const compressible = Buffer.from('{"name":"rokuban"}\n'.repeat(256))
    await writeFile(sourcePath, compressible)
    await writeFile(excludedPath, compressible)
    assert.equal(await generateCompressedAssets(directory), 2)
    await readFile(`${sourcePath}.gz`)
    await readFile(`${sourcePath}.br`)
    await assert.rejects(readFile(`${smallPath}.gz`), { code: 'ENOENT' })
    await assert.rejects(readFile(`${smallPath}.br`), { code: 'ENOENT' })
    await assert.rejects(readFile(`${excludedPath}.gz`), { code: 'ENOENT' })
    await assert.rejects(readFile(`${excludedPath}.br`), { code: 'ENOENT' })

    const incompressible = Buffer.alloc(2048)
    for (let i = 0; i < incompressible.length; i += 32) {
      createHash('sha256').update(`rokuban:${i}`).digest().copy(incompressible, i)
    }
    await writeFile(sourcePath, incompressible)
    assert.equal(await generateCompressedAssets(directory), 0)

    await assert.rejects(readFile(`${sourcePath}.gz`), { code: 'ENOENT' })
    await assert.rejects(readFile(`${sourcePath}.br`), { code: 'ENOENT' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('build command generates variants under its default dist directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rokuban-assets-cli-'))
  try {
    const scripts = path.join(root, 'scripts')
    const dist = path.join(root, 'dist')
    const script = path.join(scripts, 'compress-assets.mjs')
    const sourcePath = path.join(dist, 'bundle.js')
    const source = Buffer.from('export const rokuban = true;\n'.repeat(1000))
    await mkdir(scripts)
    await mkdir(dist)
    await writeFile(script, await readFile(fileURLToPath(new URL('./compress-assets.mjs', import.meta.url))))
    await writeFile(sourcePath, source)

    const output = execFileSync(process.execPath, [script], { encoding: 'utf8' })
    assert.match(output, /Generated 2 precompressed static variants\./)
    assert.deepEqual(gunzipSync(await readFile(`${sourcePath}.gz`)), source)
    assert.deepEqual(brotliDecompressSync(await readFile(`${sourcePath}.br`)), source)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
