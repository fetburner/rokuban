import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createShardMatrix,
  createCIPlan,
  discoverScripts,
  estimateSeconds,
  readTimings,
  resolveViteCLI,
  runScripts,
  selectCIScripts,
  selectScriptsByName,
  summaryHeading,
  validateGoDepsDeclarations,
  waitForPreview,
  writeTimings,
} from '../run.mjs'

describe('e2e/run.mjs の CI 対象選別', () => {
  it('要件宣言の追加で外れ、削除で戻る。finish の有無は対象を決めない', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-select-'))
    try {
      writeFileSync(path.join(directory, 'run.mjs'), '')
      writeFileSync(path.join(directory, 'validate-fixtures.mjs'), '')
      writeFileSync(path.join(directory, 'shared.mjs'), 'export const helper = true\n')
      writeFileSync(path.join(directory, 'with-finish.mjs'), "import { helper } from './shared.mjs'\nawait finish([])\n")
      writeFileSync(path.join(directory, 'without-finish.mjs'), '// no finish call\n')
      writeFileSync(path.join(directory, 'webkit.mjs'), '// e2e-needs: webkit\n')
      writeFileSync(path.join(directory, 'body-declaration.mjs'), "const value = true\n// e2e-needs: manual\n")
      writeFileSync(path.join(directory, 'shebang-needs.mjs'), '#!/usr/bin/env node\n// e2e-needs: db-state\n')
      writeFileSync(path.join(directory, 'go-check.mjs'), '// e2e-go-deps: ./internal/streamer\n// browser check\n')
      writeFileSync(path.join(directory, 'two-go-deps.mjs'), '// e2e-go-deps: ./internal/streamer ./internal/mediaexec\n')

      expect(selectCIScripts(directory).map(({ name }) => name)).toEqual([
        'body-declaration.mjs',
        'go-check.mjs',
        'two-go-deps.mjs',
        'with-finish.mjs',
        'without-finish.mjs',
      ])
      expect(discoverScripts(directory).map(({ name }) => name)).toEqual([
        'body-declaration.mjs',
        'go-check.mjs',
        'shebang-needs.mjs',
        'two-go-deps.mjs',
        'webkit.mjs',
        'with-finish.mjs',
        'without-finish.mjs',
      ])

      const candidate = path.join(directory, 'with-finish.mjs')
      writeFileSync(candidate, '// e2e-needs: db-state\n' + "import { helper } from './shared.mjs'\nawait finish([])\n")
      expect(selectCIScripts(directory).map(({ name }) => name)).toEqual([
        'body-declaration.mjs',
        'go-check.mjs',
        'two-go-deps.mjs',
        'without-finish.mjs',
      ])

      writeFileSync(candidate, "import { helper } from './shared.mjs'\nawait finish([])\n")
      expect(selectCIScripts(directory).map(({ name }) => name)).toEqual([
        'body-declaration.mjs',
        'go-check.mjs',
        'two-go-deps.mjs',
        'with-finish.mjs',
        'without-finish.mjs',
      ])
      expect(discoverScripts(directory).map(({ name }) => name)).toEqual([
        'body-declaration.mjs',
        'go-check.mjs',
        'shebang-needs.mjs',
        'two-go-deps.mjs',
        'webkit.mjs',
        'with-finish.mjs',
        'without-finish.mjs',
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('Go 依存宣言を読み、指定された CI 判定だけを選ぶ', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-go-deps-'))
    try {
      writeFileSync(path.join(directory, 'run.mjs'), '')
      writeFileSync(path.join(directory, 'validate-fixtures.mjs'), '')
      writeFileSync(path.join(directory, 'one.mjs'), '// e2e-go-deps: ./internal/streamer\n')
      writeFileSync(path.join(directory, 'two.mjs'), '// e2e-go-deps: ./internal/mediaexec ./internal/streamer\n')
      writeFileSync(path.join(directory, 'plain.mjs'), '// no Go dependency\n')

      const scripts = discoverScripts(directory)
      expect(scripts.map(({ name, goDeps }) => [name, goDeps])).toEqual([
        ['one.mjs', ['./internal/streamer']],
        ['plain.mjs', []],
        ['two.mjs', ['./internal/mediaexec', './internal/streamer']],
      ])
      expect(selectScriptsByName(selectCIScripts(directory), ['two', 'one.mjs']).map(({ name }) => name)).toEqual([
        'one.mjs',
        'two.mjs',
      ])
      expect(() => selectScriptsByName(selectCIScripts(directory), ['missing'])).toThrow('判定スクリプトが見つからない')

      expect(() => validateGoDepsDeclarations()).not.toThrow()
      const productionGoChecks = discoverScripts().filter(({ goDeps }) => goDeps.length > 0)
      expect(productionGoChecks.map(({ name, goDeps }) => [name, goDeps])).toEqual([
        ['home-resume-frame.mjs', ['./internal/worker']],
        ['recording-playback-timeline.mjs', ['./internal/worker']],
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('CI 判定が相対 import 先で Go を起動する場合も宣言を要求する', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-go-check-'))
    try {
      writeFileSync(path.join(directory, 'run.mjs'), '')
      writeFileSync(path.join(directory, 'validate-fixtures.mjs'), '')
      writeFileSync(path.join(directory, 'check.mjs'), "import './fixture.mjs'\n")
      const fixture = path.join(directory, 'fixture.mjs')
      writeFileSync(fixture, "execFileSync('go', ['test', './internal/worker'])\n")

      expect(() => validateGoDepsDeclarations(directory)).toThrow('check.mjs: Go を起動する fixture.mjs に e2e-go-deps 宣言がありません')

      writeFileSync(fixture, "runOutput('go', ['test', './internal/streamer'])\n")
      expect(() => validateGoDepsDeclarations(directory)).toThrow('check.mjs: Go を起動する fixture.mjs に e2e-go-deps 宣言がありません')

      writeFileSync(path.join(directory, 'check.mjs'), "// e2e-go-deps: ./internal/worker\nimport './fixture.mjs'\n")
      expect(() => validateGoDepsDeclarations(directory)).not.toThrow()

      writeFileSync(path.join(directory, 'check.mjs'), "// e2e-go-deps: ./internal/worker/...\nimport './fixture.mjs'\n")
      expect(() => validateGoDepsDeclarations(directory)).toThrow('e2e-go-deps: 不正な Go パッケージ指定: ./internal/worker/...')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('e2e/run.mjs の CLI', () => {
  it('--matrix の削除後も手元の選択入口は維持し、旧 matrix 入口を受け付けない', () => {
    const runner = path.resolve(process.cwd(), 'e2e/run.mjs')
    const result = spawnSync(process.execPath, [runner, '--matrix', '5'], { encoding: 'utf8' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('使い方:')
  })

  it('--shard は --scripts と一緒でなければ受け付けない', () => {
    const runner = path.resolve(process.cwd(), 'e2e/run.mjs')
    const result = spawnSync(process.execPath, [runner, '--shard', '1/5'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, E2E_URL: 'http://127.0.0.1:9' },
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('使い方:')
  })

  it('--ci-plan は E2E_CI_TIMINGS_DIR の実測で配分する', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-ci-plan-cli-'))
    try {
      const runner = path.resolve(process.cwd(), 'e2e/run.mjs')
      const timings: Record<string, number> = Object.fromEntries(selectCIScripts().map(({ name }) => [name, 1]))
      timings['cls.mjs'] = 10000
      writeFileSync(path.join(directory, 'timings.json'), JSON.stringify(timings))
      const outputFile = path.join(directory, 'output')
      const result = spawnSync(process.execPath, [runner, '--ci-plan'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          E2E_CI_FULL: 'true',
          GITHUB_OUTPUT: outputFile,
          E2E_CI_TIMINGS_DIR: directory,
        },
      })
      expect(result.status).toBe(0)
      const matrixJSON = readFileSync(outputFile, 'utf8').match(/^matrix=(.*)$/m)?.[1] ?? '{"include":[]}'
      expect(JSON.parse(matrixJSON).include[0]).toEqual({ shard: '1', count: '5', needs_go: false, scripts: 'cls' })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('e2e/run.mjs の step summary 見出し', () => {
  it('5 shard の結果表を重複しない見出しで識別する', () => {
    const headings = Array.from({ length: 5 }, (_, index) =>
      summaryHeading({ number: index + 1, count: 5 }),
    )

    expect(headings).toEqual([
      'Browser E2E (shard 1/5)',
      'Browser E2E (shard 2/5)',
      'Browser E2E (shard 3/5)',
      'Browser E2E (shard 4/5)',
      'Browser E2E (shard 5/5)',
    ])
    expect(new Set(headings).size).toBe(5)
    expect(summaryHeading(null)).toBe('Browser E2E')
  })
})

describe('e2e/run.mjs の CI shard matrix', () => {
  it('Go 依存の有無、空 shard、番号を反映し、選択対象も同じ規則で分割する', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-matrix-'))
    try {
      writeFileSync(path.join(directory, 'run.mjs'), '')
      writeFileSync(path.join(directory, 'validate-fixtures.mjs'), '')
      const writeSizedScript = (name: string, byteLength: number, goPackage?: string) => {
        const declaration = goPackage ? `// e2e-go-deps: ${goPackage}\n` : ''
        const prefix = `${declaration}// `
        writeFileSync(path.join(directory, name), `${prefix}${'x'.repeat(byteLength - prefix.length - 1)}\n`)
      }
      writeSizedScript('go-large.mjs', 300, './internal/worker')
      writeSizedScript('plain-medium.mjs', 200)
      writeSizedScript('go-small.mjs', 100, './internal/streamer')

      const scripts = selectCIScripts(directory)
      expect(createShardMatrix(scripts, 5, estimateSeconds(scripts, new Map(), directory))).toEqual([
        { shard: '1', count: '5', needs_go: true, scripts: 'go-large' },
        { shard: '2', count: '5', needs_go: false, scripts: 'plain-medium' },
        { shard: '3', count: '5', needs_go: true, scripts: 'go-small' },
      ])

      const selected = selectScriptsByName(scripts, ['plain-medium', 'go-small.mjs'])
      expect(createShardMatrix(selected, 4, estimateSeconds(selected, new Map(), directory))).toEqual([
        { shard: '1', count: '4', needs_go: false, scripts: 'plain-medium' },
        { shard: '2', count: '4', needs_go: true, scripts: 'go-small' },
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('e2e/run.mjs の実測の読み込み', () => {
  it('無いディレクトリ・読めないファイル・不正な値を除き、重複は大きい方を使う', () => {
    const parent = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-timings-read-'))
    try {
      const warnings: string[] = []
      const warn = (message: string) => warnings.push(message)
      const missing = path.join(parent, 'missing')
      expect([...readTimings(missing, warn)]).toEqual([])
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('実測が無い')

      const directory = path.join(parent, 'timings')
      mkdirSync(directory)
      writeFileSync(path.join(directory, 'a.json'), '{"one.mjs": 10, "two.mjs": 5}')
      writeFileSync(path.join(directory, 'b.json'), '{"two.mjs": 7, "bad.mjs": -1, "text.mjs": "3", "three.mjs": 0}')
      writeFileSync(path.join(directory, 'c.json'), 'not json')
      writeFileSync(path.join(directory, 'd.json'), '[1, 2]')
      writeFileSync(path.join(directory, 'e.txt'), '{"one.mjs": 99}')

      const readWarnings: string[] = []
      const timings = readTimings(directory, (message: string) => readWarnings.push(message))
      expect([...timings]).toEqual([
        ['one.mjs', 10],
        ['two.mjs', 7],
        ['three.mjs', 0],
      ])
      expect(readWarnings).toHaveLength(4)
      expect(readWarnings[0]).toContain('bad.mjs')
      expect(readWarnings[1]).toContain('text.mjs')
      expect(readWarnings[2]).toContain('c.json')
      expect(readWarnings[3]).toContain('d.json')
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})

describe('e2e/run.mjs の見積もりと配分', () => {
  it('実測があれば byte 数より実測で配分する', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-estimate-measured-'))
    try {
      writeFileSync(path.join(directory, 'heavy.mjs'), 'x'.repeat(10))
      writeFileSync(path.join(directory, 'mid.mjs'), 'x'.repeat(200))
      writeFileSync(path.join(directory, 'light.mjs'), 'x'.repeat(300))
      const scripts = [
        { name: 'heavy.mjs', needs: [], goDeps: [] },
        { name: 'mid.mjs', needs: [], goDeps: [] },
        { name: 'light.mjs', needs: [], goDeps: [] },
      ]
      const timings = new Map([['heavy.mjs', 100], ['mid.mjs', 60], ['light.mjs', 40]])
      expect(createShardMatrix(scripts, 2, estimateSeconds(scripts, timings, directory))).toEqual([
        { shard: '1', count: '2', needs_go: false, scripts: 'heavy' },
        { shard: '2', count: '2', needs_go: false, scripts: 'light,mid' },
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('実測が無ければ byte 数だけの配分と同じになる', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-estimate-bytes-'))
    try {
      writeFileSync(path.join(directory, 'heavy.mjs'), 'x'.repeat(10))
      writeFileSync(path.join(directory, 'mid.mjs'), 'x'.repeat(200))
      writeFileSync(path.join(directory, 'light.mjs'), 'x'.repeat(300))
      writeFileSync(path.join(directory, 'tie.mjs'), 'x'.repeat(10))
      const scripts = ['heavy.mjs', 'mid.mjs', 'light.mjs', 'tie.mjs'].map((name) => ({ name, needs: [], goDeps: [] }))
      expect(createShardMatrix(scripts, 2, estimateSeconds(scripts, new Map(), directory))).toEqual([
        { shard: '1', count: '2', needs_go: false, scripts: 'light' },
        { shard: '2', count: '2', needs_go: false, scripts: 'heavy,mid,tie' },
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('実測の無い判定は byte 数に実測のある判定の秒 / byte を掛けて見積もる', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-estimate-ratio-'))
    try {
      writeFileSync(path.join(directory, 'a.mjs'), 'x'.repeat(100))
      writeFileSync(path.join(directory, 'b.mjs'), 'x'.repeat(100))
      writeFileSync(path.join(directory, 'c.mjs'), 'x'.repeat(400))
      const scripts = ['a.mjs', 'b.mjs', 'c.mjs'].map((name) => ({ name, needs: [], goDeps: [] }))
      const timings = new Map([['a.mjs', 50], ['b.mjs', 50]])
      const estimates = estimateSeconds(scripts, timings, directory)
      expect(estimates).toEqual(new Map([['a.mjs', 50], ['b.mjs', 50], ['c.mjs', 200]]))
      expect(createShardMatrix(scripts, 2, estimates)).toEqual([
        { shard: '1', count: '2', needs_go: false, scripts: 'c' },
        { shard: '2', count: '2', needs_go: false, scripts: 'a,b' },
      ])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('e2e/run.mjs の実測の書き出し', () => {
  it('成功した判定の秒だけを書く', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-timings-write-'))
    try {
      const file = path.join(directory, 'timings.json')
      writeTimings(file, [
        { name: 'a.mjs', code: 0, seconds: 12.34 },
        { name: 'b.mjs', code: 1, seconds: 3 },
        { name: 'c.mjs', code: 0, seconds: 7.21 },
      ])
      expect(readFileSync(file, 'utf8')).toBe('{\n  "a.mjs": 12.3,\n  "c.mjs": 7.2\n}\n')
      expect([...readTimings(directory, () => {})]).toEqual([['a.mjs', 12.3], ['c.mjs', 7.2]])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('e2e/run.mjs の CI 計画', () => {
  it('全件では全判定を shard に割り、GitHub output に書き出す', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-plan-full-'))
    const outputFile = path.join(directory, 'output')
    try {
      writeFileSync(path.join(directory, 'a.mjs'), 'a'.repeat(20))
      writeFileSync(path.join(directory, 'b.mjs'), 'b'.repeat(30))
      const plan = createCIPlan({
        full: true,
        outputFile,
        directory,
        shardCount: 5,
        scripts: [
          { name: 'a.mjs', needs: [], goDeps: [] },
          { name: 'b.mjs', needs: [], goDeps: ['./internal/worker'] },
        ],
        runCommand: () => { throw new Error('全件計画では子プロセスを呼ばない') },
      })

      expect(plan.matrix).toEqual({ include: [
        { shard: '1', count: '5', needs_go: true, scripts: 'b' },
        { shard: '2', count: '5', needs_go: false, scripts: 'a' },
      ] })
      expect(plan.planned_skip).toBe(false)
      expect(readFileSync(outputFile, 'utf8')).toBe([
        'matrix={"include":[{"shard":"1","count":"5","needs_go":true,"scripts":"b"},{"shard":"2","count":"5","needs_go":false,"scripts":"a"}]}',
        'planned_skip=false',
        '',
      ].join('\n'))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('変更ファイルを citest に一度渡し、出力された依存を宣言した判定だけを割る', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-plan-partial-'))
    const distDirectory = path.join(directory, 'web', 'dist')
    try {
      for (const name of ['worker.mjs', 'streamer.mjs', 'plain.mjs']) writeFileSync(path.join(directory, name), name.repeat(10))
      const commands: Array<{ command: string; args: string[]; input?: string }> = []
      const plan = createCIPlan({
        full: false,
        baseSha: 'base-sha',
        directory,
        distDirectory,
        shardCount: 5,
        scripts: [
          { name: 'worker.mjs', needs: [], goDeps: ['./internal/worker'] },
          { name: 'streamer.mjs', needs: [], goDeps: ['./internal/streamer'] },
          { name: 'plain.mjs', needs: [], goDeps: [] },
        ],
        runCommand: (command, args, input) => {
          commands.push({ command, args, input })
          return command === 'git' ? 'internal/worker/file.go\0' : 'github.com/fetburner/rokuban/internal/worker\n'
        },
      })

      expect(commands).toEqual([
        { command: 'git', args: ['diff', '--name-only', '-z', '--no-renames', 'base-sha', 'HEAD'], input: undefined },
        { command: 'go', args: ['run', './scripts/citest', '-body-only', '-base', 'base-sha', './internal/worker', './internal/streamer'], input: 'internal/worker/file.go ' },
      ])
      expect(plan.matrix).toEqual({ include: [{ shard: '1', count: '5', needs_go: true, scripts: 'worker' }] })
      expect(plan.planned_skip).toBe(false)
      expect(readFileSync(path.join(distDirectory, '.keep'), 'utf8')).toBe('')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('影響する Go 依存が無い場合は空の計画を skip として書く', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-plan-empty-'))
    const distDirectory = path.join(directory, 'web', 'dist')
    const outputFile = path.join(directory, 'output')
    try {
      writeFileSync(path.join(directory, 'go.mjs'), 'go'.repeat(20))
      const plan = createCIPlan({
        full: false,
        baseSha: 'base-sha',
        outputFile,
        directory,
        distDirectory,
        scripts: [{ name: 'go.mjs', needs: [], goDeps: ['./internal/worker'] }],
        runCommand: (command) => command === 'git' ? 'docs/readme.md\0' : '',
      })

      expect(plan.matrix).toEqual({ include: [] })
      expect(plan.planned_skip).toBe(true)
      expect(readFileSync(outputFile, 'utf8')).toBe('matrix={"include":[]}\nplanned_skip=true\n')
      expect(readFileSync(path.join(distDirectory, '.keep'), 'utf8')).toBe('')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('Go 依存は import path の完全一致だけで選ぶ', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-plan-exact-'))
    try {
      writeFileSync(path.join(directory, 'wildcard.mjs'), 'wildcard'.repeat(10))
      const plan = createCIPlan({
        full: false,
        baseSha: 'base-sha',
        directory,
        distDirectory: path.join(directory, 'dist'),
        scripts: [{ name: 'wildcard.mjs', needs: [], goDeps: ['./internal/worker/...'] }],
        runCommand: (command) => command === 'git'
          ? 'internal/worker/service/worker.go\0'
          : 'github.com/fetburner/rokuban/internal/worker/service\n',
      })

      expect(plan.matrix).toEqual({ include: [] })
      expect(plan.planned_skip).toBe(true)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('全件・部分実行・未知の判定・実測なし・壊れた実測で、対象の判定が shard に 1 度ずつ入る', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-plan-once-'))
    try {
      const scripts = Array.from({ length: 9 }, (_, index) => {
        const name = `job-${index + 1}.mjs`
        writeFileSync(path.join(directory, name), 'x'.repeat((index + 1) * 10))
        const goDeps = index === 1 || index === 4 ? ['./internal/worker'] : index === 6 ? ['./internal/streamer'] : []
        return { name, needs: [], goDeps }
      })
      const goDepsByName = new Map(scripts.map(({ name, goDeps }) => [name.replace(/\.mjs$/, ''), goDeps]))
      const measured = {
        'job-1.mjs': 3,
        'job-2.mjs': 8,
        'job-3.mjs': 1,
        'job-4.mjs': 9,
        'job-5.mjs': 4,
        'job-6.mjs': 6,
        'job-7.mjs': 2,
        'job-8.mjs': 5,
        'job-9.mjs': 7,
      }
      const timingsDir = (name: string, files: Record<string, string>) => {
        const dir = path.join(directory, name)
        mkdirSync(dir)
        for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text)
        return dir
      }
      const allNames = ['job-1', 'job-2', 'job-3', 'job-4', 'job-5', 'job-6', 'job-7', 'job-8', 'job-9']
      const cases = [
        { label: 'full', full: true, timingsDirectory: timingsDir('all', { 'timings.json': JSON.stringify(measured) }), targets: allNames },
        { label: 'partial', full: false, timingsDirectory: timingsDir('partial', { 'timings.json': JSON.stringify(measured) }), targets: ['job-2', 'job-5'] },
        {
          label: 'two unmeasured',
          full: true,
          timingsDirectory: timingsDir('two-missing', {
            'timings.json': JSON.stringify({
              'job-1.mjs': 3,
              'job-2.mjs': 8,
              'job-3.mjs': 1,
              'job-4.mjs': 9,
              'job-5.mjs': 4,
              'job-6.mjs': 6,
              'job-7.mjs': 2,
            }),
          }),
          targets: allNames,
        },
        { label: 'missing directory', full: true, timingsDirectory: path.join(directory, 'missing'), targets: allNames },
        {
          label: 'broken files',
          full: true,
          timingsDirectory: timingsDir('broken', {
            'c.json': 'not json',
            'd.json': '{"job-1.mjs": -3, "job-3.mjs": 2}',
          }),
          targets: allNames,
        },
      ]

      for (const testCase of cases) {
        const planMatrix = () => createCIPlan({
          full: testCase.full,
          baseSha: 'base-sha',
          directory,
          distDirectory: path.join(directory, 'dist'),
          shardCount: 5,
          scripts,
          timingsDirectory: testCase.timingsDirectory,
          warn: () => {},
          runCommand: (command) => command === 'git'
            ? 'internal/worker/x.go\0'
            : 'github.com/fetburner/rokuban/internal/worker\n',
        }).matrix
        const matrix = planMatrix()
        const include = matrix.include
        const assigned = include.flatMap(({ scripts: list }) => list.split(','))

        expect([...assigned].sort(), testCase.label).toEqual(testCase.targets)
        expect(new Set(assigned).size, testCase.label).toBe(assigned.length)
        for (const entry of include) {
          expect(entry.scripts, testCase.label).not.toBe('')
          const names = entry.scripts.split(',')
          expect(entry.needs_go, testCase.label).toBe(names.some((name) => (goDepsByName.get(name) ?? []).length > 0))
        }
        expect(new Set(include.map(({ shard }) => shard)).size, testCase.label).toBe(include.length)
        expect(planMatrix(), testCase.label).toEqual(matrix)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('e2e/run.mjs の preview readiness', () => {
  it('pnpm を介さず Node から Vite CLI を起動できる', () => {
    const result = spawnSync(process.execPath, [resolveViteCLI(), '--version'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/^vite\/\d/)
  })

  it('preview が応答したら判定を始められる', async () => {
    const child = { exitCode: null, signalCode: null }
    const fetchImpl = async () => ({ ok: true })
    await expect(waitForPreview(child, 'http://localhost:40773/', () => undefined, fetchImpl)).resolves.toBeUndefined()
  })

  it('preview が起動直後に終了したら判定を始めない', async () => {
    const child = { exitCode: 1, signalCode: null }
    const fetchImpl = async () => { throw new Error('応答前に終了したため fetch しない') }
    await expect(waitForPreview(child, 'http://localhost:40773/', () => undefined, fetchImpl))
      .rejects.toThrow('Static SPA server exited with 1')
  })
})

describe('runScripts', () => {
  const script = (name: string) => ({ name, needs: [], goDeps: [] })

  it('同時に走らせる数を守り、見積もりの大きい順に始め、結果は渡した順で返す', async () => {
    const scripts = ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs'].map(script)
    const estimates = new Map([['a.mjs', 1], ['b.mjs', 9], ['c.mjs', 5], ['d.mjs', 3]])
    const started: string[] = []
    let running = 0
    let peak = 0
    const results = await runScripts(scripts, 2, async ({ name }: { name: string }) => {
      started.push(name)
      running++
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 5))
      running--
      return { name, code: 0, signal: null, seconds: 0 }
    }, estimates)
    expect(peak).toBe(2)
    expect(started.slice(0, 2)).toEqual(['b.mjs', 'c.mjs'])
    expect(results.map(({ name }) => name)).toEqual(['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs'])
  })

  it('1 本ずつなら渡した順に走らせる', async () => {
    const started: string[] = []
    await runScripts(['b.mjs', 'a.mjs'].map(script), 1, async ({ name }: { name: string }) => {
      started.push(name)
      return { name, code: 0, signal: null, seconds: 0 }
    }, new Map([['a.mjs', 9]]))
    expect(started).toEqual(['b.mjs', 'a.mjs'])
  })

  it('同時に走らせる数が不正なら投げる', async () => {
    await expect(runScripts([], 0, async () => ({}))).rejects.toThrow(RangeError)
  })
})

