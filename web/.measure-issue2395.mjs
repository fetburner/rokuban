import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite'

const mode = process.argv[2]
const webDir = fileURLToPath(new URL('./', import.meta.url))
if (mode !== 'before' && mode !== 'after') throw new Error('Pass before or after')

const pageModules = [
  ['HomePage', './pages/home'],
  ['ProgramsPage', './pages/programs'],
  ['SearchPage', './pages/search'],
  ['RulesPage', './pages/rules'],
  ['SeriesPage', './pages/series'],
  ['CMLogosPage', './pages/cm-logos'],
  ['CMLogoStationPage', './pages/cm-logos'],
  ['ReservationsPage', './pages/reservations'],
  ['ReservationDetailPage', './pages/reservation-detail'],
  ['RecordingsPage', './pages/recordings'],
  ['RecordingDetailPage', './pages/recording-detail'],
  ['SeriesHubPage', './pages/series-hub'],
  ['LivePage', './pages/live'],
]

function routeLazySource(code) {
  code = code.replace(
    "import { createRootRoute, createRoute, HeadContent, Outlet, redirect } from '@tanstack/react-router'",
    "import { createRootRoute, createRoute, HeadContent, lazyRouteComponent, Outlet, redirect } from '@tanstack/react-router'",
  )
  code = code.replace(/^import \{[^\n]+\} from '\.\/pages\/[^']+'\n/gmu, '')
  for (const [exportName, modulePath] of pageModules) {
    const eager = `component: ${exportName},`
    const lazy = `component: lazyRouteComponent(() => import('${modulePath}'), '${exportName}'),`
    if (!code.includes(eager)) throw new Error(`Missing route component ${exportName}`)
    code = code.replace(eager, lazy)
  }
  if (/^import \{[^\n]+\} from '\.\/pages\//mu.test(code)) {
    throw new Error('A page import remained eager')
  }
  return code
}

const reports = []
const measurementPlugin = {
  name: 'issue-2395-measurement-only-route-split',
  enforce: 'pre',
  transform(code, id) {
    if (id.endsWith('/src/routes.tsx')) code = routeLazySource(code)
    if (mode === 'before' && id.includes('/src/')) {
      code = code.replace(
        /from\s+(['"])@\/api\/zod\/(?:list-programs|list-recordings|search-programs|put-recording-playback-position)\1/gu,
        "from '@/api/zod'",
      )
    }
    return code
  },
  generateBundle(_options, bundle) {
    const chunks = Object.values(bundle).filter((output) => output.type === 'chunk')
    const entry = chunks.find((chunk) => chunk.isEntry)
    if (!entry) throw new Error('No JavaScript entry chunk found')
    const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]))

    function staticClosure(root, seen = new Set()) {
      if (seen.has(root.fileName)) return seen
      seen.add(root.fileName)
      for (const imported of root.imports) {
        const child = byFile.get(imported)
        if (child) staticClosure(child, seen)
      }
      return seen
    }

    function chunkList(files) {
      return [...files].map((fileName) => byFile.get(fileName)).filter(Boolean)
    }

    function moduleSizes(selectedChunks) {
      const modules = []
      const seen = new Set()
      for (const chunk of selectedChunks) {
        for (const [id, metadata] of Object.entries(chunk.modules)) {
          const normalized = id.replaceAll('\\', '/')
          if (!normalized.includes('/src/api/zod')) continue
          if (seen.has(normalized)) continue
          seen.add(normalized)
          modules.push({
            path: normalized.split('/src/').at(-1),
            chunk: chunk.fileName,
            originalLength: metadata.originalLength,
            renderedLength: metadata.renderedLength,
            renderedExports: metadata.renderedExports,
            removedExports: metadata.removedExports,
          })
        }
      }
      return modules
    }

    const entryClosure = staticClosure(entry)
    const homeChunk = chunks.find((chunk) =>
      Object.keys(chunk.modules).some((id) => id.replaceAll('\\', '/').endsWith('/src/pages/home.tsx')),
    )
    const startupClosure = new Set(entryClosure)
    if (homeChunk) {
      for (const fileName of staticClosure(homeChunk)) startupClosure.add(fileName)
    }
    const entryChunks = chunkList(entryClosure)
    const startupChunks = chunkList(startupClosure)

    function closureTotals(selectedChunks) {
      return {
        chunkCount: selectedChunks.length,
        outputBytes: selectedChunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.code), 0),
        gzipEquivalentBytes: selectedChunks.reduce((sum, chunk) => sum + gzipSync(chunk.code).length, 0),
        chunks: selectedChunks.map((chunk) => chunk.fileName),
      }
    }

    const apiDir = fileURLToPath(new URL('./src/api/', import.meta.url))
    const generatedFiles = []
    function collectGeneratedFiles(directory) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = resolve(directory, entry.name)
        if (entry.isDirectory()) collectGeneratedFiles(path)
        else if (entry.name.endsWith('.ts') && (String(path).includes('/zod.ts') || String(path).includes('/zod/'))) {
          const bytes = readFileSync(path)
          generatedFiles.push({
            path: String(path).split('/src/').at(-1),
            bytes: bytes.length,
            gzipEquivalentBytes: gzipSync(bytes).length,
          })
        }
      }
    }
    collectGeneratedFiles(apiDir)
    generatedFiles.sort((a, b) => a.path.localeCompare(b.path))

    const selectedFiles = mode === 'before'
      ? ['src/api/zod.ts']
      : [
          'src/api/zod/list-programs.ts',
          'src/api/zod/list-recordings.ts',
          'src/api/zod/search-programs.ts',
          'src/api/zod/put-recording-playback-position.ts',
        ]
    const sourceFileSizes = selectedFiles.map((relativePath) => {
      const path = resolve(webDir, relativePath)
      const bytes = readFileSync(path)
      return { path: relativePath, bytes: bytes.length, gzipEquivalentBytes: gzipSync(bytes).length }
    })

    reports.push({
      mode,
      entryChunk: entry.fileName,
      entryChunkBytes: Buffer.byteLength(entry.code),
      entryChunkGzipEquivalentBytes: gzipSync(entry.code).length,
      staticEntryChunks: entryChunks.map((chunk) => ({
        path: chunk.fileName,
        bytes: Buffer.byteLength(chunk.code),
        gzipEquivalentBytes: gzipSync(chunk.code).length,
      })),
      staticEntryClosureTotals: closureTotals(entryChunks),
      startupRouteChunk: homeChunk?.fileName,
      startupRouteClosureTotals: closureTotals(startupChunks),
      zodModulesInStaticEntry: moduleSizes(entryChunks),
      zodRenderedLengthInStaticEntry: moduleSizes(entryChunks).reduce((sum, module) => sum + (module.renderedLength ?? 0), 0),
      zodModulesInInitialRouteClosure: moduleSizes(startupChunks),
      zodRenderedLengthInInitialRouteClosure: moduleSizes(startupChunks).reduce((sum, module) => sum + (module.renderedLength ?? 0), 0),
      generatedRuntimeSources: sourceFileSizes,
      allGeneratedZodSources: generatedFiles,
    })
  },
}

await build({
  configFile: './vite.config.ts',
  logLevel: 'silent',
  plugins: [measurementPlugin],
  build: {
    outDir: `.measure-dist-${mode}`,
    emptyOutDir: true,
    reportCompressedSize: false,
  },
})

const report = reports.at(-1)
const distDir = resolve(webDir, `.measure-dist-${mode}`)
function emittedFiles(fileNames) {
  return fileNames.map((path) => {
    const bytes = readFileSync(join(distDir, path))
    return { path, bytes: bytes.length, gzipEquivalentBytes: gzipSync(bytes).length }
  })
}
function emittedClosureTotals(fileNames) {
  const files = emittedFiles(fileNames)
  return {
    chunkCount: files.length,
    outputBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    gzipEquivalentBytes: files.reduce((sum, file) => sum + file.gzipEquivalentBytes, 0),
    chunks: files.map((file) => file.path),
  }
}
report.staticEntryChunks = emittedFiles(report.staticEntryChunks.map((chunk) => chunk.path))
report.staticEntryClosureTotals = emittedClosureTotals(report.staticEntryClosureTotals.chunks)
report.startupRouteClosureTotals = emittedClosureTotals(report.startupRouteClosureTotals.chunks)
const emittedEntry = emittedFiles([report.entryChunk])[0]
report.entryChunkBytes = emittedEntry.bytes
report.entryChunkGzipEquivalentBytes = emittedEntry.gzipEquivalentBytes

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
