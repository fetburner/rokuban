import { realpathSync } from 'node:fs'
import { readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const compressibleExtensions = new Set(['.css', '.html', '.js', '.json'])
const minimumInputBytes = 256
const minimumSavingsBytes = 32

export async function generateCompressedAssets(directory = dist) {
  const files = await collectFiles(directory)
  let variants = 0

  for (const file of files) {
    if (!compressibleExtensions.has(extname(file).toLowerCase())) continue

    await removeIfPresent(`${file}.gz`)
    await removeIfPresent(`${file}.br`)
    const input = await readFile(file)
    if (input.byteLength < minimumInputBytes) continue

    const gzip = gzipSync(input, { level: 9, mtime: 0 })
    const brotli = brotliCompressSync(input, {
      params: {
        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
        [constants.BROTLI_PARAM_QUALITY]: 11,
      },
    })

    if (input.byteLength - gzip.byteLength >= minimumSavingsBytes) {
      await writeFile(`${file}.gz`, gzip)
      variants++
    }
    if (input.byteLength - brotli.byteLength >= minimumSavingsBytes) {
      await writeFile(`${file}.br`, brotli)
      variants++
    }
  }

  return variants
}

async function collectFiles(directory) {
  const result = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name)
    if (entry.isDirectory()) result.push(...await collectFiles(entryPath))
    else if (entry.isFile()) result.push(entryPath)
  }
  return result
}

async function removeIfPresent(file) {
  try {
    await unlink(file)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

// import.meta.url は実体パスに解決されるので、argv[1] も symlink を外して比べる。
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const variants = await generateCompressedAssets()
  if (variants === 0) {
    console.error(`No compressible assets were found under ${dist}; nothing was generated.`)
    process.exitCode = 1
  } else {
    console.log(`Generated ${variants} precompressed static variants.`)
  }
}
