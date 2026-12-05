import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import type { Plugin } from 'vite'

// SPA 配信の immutable 判定 (internal/api/spa.go) と同じ出力名に限る。
const fingerprintedText = /^assets\/.+-[A-Za-z0-9_-]{8}\.(js|css)$/
const minSize = 1024

/** Go の埋め込み配信専用。元のファイルと公開 URL は変えない。 */
export function brotliSidecar(fileName: string, source: string | Uint8Array) {
  if (!fingerprintedText.test(fileName)) return
  const bytes = typeof source === 'string' ? Buffer.from(source) : source
  if (bytes.byteLength < minSize) return
  const compressed = brotliCompressSync(bytes, {
    params: {
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_QUALITY]: 8,
    },
  })
  if (compressed.byteLength >= Math.min(bytes.byteLength, gzipSync(bytes, { level: 6 }).byteLength)) return
  return { fileName: '.brotli/' + fileName + '.br', source: compressed }
}

export function embeddedBrotli(): Plugin {
  const cleaned = new Map<string, Promise<void>>()
  return {
    name: 'rokuban:embedded-brotli',
    apply: 'build',
    enforce: 'post',
    buildStart() {
      cleaned.clear()
    },
    // generateBundle の後にも Vite が preload 用コードを加えることがある。
    // 出力済みの最終バイトだけを圧縮し、古い圧縮版を残さない。
    writeBundle: {
      order: 'post',
      sequential: true,
      async handler({ dir }, bundle) {
        if (!dir) return
        const outDir = resolve(dir)
        // 同じディレクトリへ複数出力する場合も、初回だけ掃除する。
        let cleanup = cleaned.get(outDir)
        if (!cleanup) {
          cleanup = rm(join(outDir, '.brotli'), { recursive: true, force: true })
          cleaned.set(outDir, cleanup)
        }
        await cleanup
        for (const fileName of Object.keys(bundle)) {
          if (!fingerprintedText.test(fileName)) continue
          const compressed = brotliSidecar(fileName, await readFile(join(outDir, fileName)))
          if (!compressed) continue
          const target = join(outDir, compressed.fileName)
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, compressed.source)
        }
      },
    },
  }
}
