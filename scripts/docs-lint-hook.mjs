#!/usr/bin/env node
// Claude Code の Stop フック。.claude/settings.json が、エージェントが応答を終えようとしたときに呼ぶ。
// origin/main から変わった md（コミット済み・作業ツリーの変更・未追跡の新規）のうち docs:lint の対象を
// docs-lint.mjs で検査し、違反があれば textlint の出力を標準エラーに書いて終了コード 2 で返す。Claude Code は、
// 終了コード 2 の Stop フックで応答の終了を止め、標準エラーをエージェントに渡す。
//
// 編集ごと（PostToolUse の Edit・Write）ではなく終了時に見るのは、エージェントが md を Bash の
// sed や python で書き換えることが多く、その編集は Edit・Write のフックに掛からないためである。
// 止めるのは 1 回だけにする。続きの応答（stop_hook_active が真）では止めず、直せない違反で
// 終われなくなるのを防ぐ。
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LAUNCHER = path.join(ROOT, 'scripts/docs-lint.mjs')

// changedMarkdown は origin/main との分岐点から変わった md を返す。PR の CI が検査する範囲と同じで、
// エージェントが終える前にコミットした変更も含む。origin/main が無い clone では HEAD から数える。
function changedMarkdown() {
  const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  let base = 'HEAD'
  try {
    base = git('merge-base', 'HEAD', 'origin/main').trim()
  } catch {
    // origin/main が無い
  }
  const files = [
    ...git('diff', '--name-only', '--diff-filter=d', base).split('\n'),
    ...git('ls-files', '--others', '--exclude-standard').split('\n'),
  ]
  return [...new Set(files.filter((file) => file.endsWith('.md')))].sort()
}

async function run(stdin) {
  if (JSON.parse(stdin).stop_hook_active) return { code: 0, message: '' }
  const changed = changedMarkdown()
  if (changed.length === 0) return { code: 0, message: '' }

  let discoverDeclaredFiles
  try {
    ;({ discoverDeclaredFiles } = await import('./docs-lint.mjs'))
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return { code: 2, message: 'md を変えたが、docs:lint の依存が入っていない。リポジトリのルートで npm ci を実行してから、npm run docs:lint で検査する\n' }
  }
  const declared = new Set(discoverDeclaredFiles())
  const targets = changed.filter((file) => declared.has(file))
  if (targets.length === 0) return { code: 0, message: '' }

  const result = spawnSync(process.execPath, [LAUNCHER, '--workers', '1', '--files', ...targets], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  if (result.status === 0) return { code: 0, message: '' }
  return {
    code: 2,
    message: `変えた md が docs:lint に通らない（CI の docs-lint ジョブも落ちる）。直してから終える。\n${result.stdout}${result.stderr}`,
  }
}

if (import.meta.main) {
  const { code, message } = await run(readFileSync(0, 'utf8'))
  process.stderr.write(message)
  process.exitCode = code
}
