// Pure helpers: no `$`, so tests call them directly.

export type Step = { name: string; run: string; cwd: string }

// Dependency installs: CI needs them on a fresh runner, a local checkout already has them.
const INSTALL = /^(npm (ci|install)|pnpm (i|install)|yarn( install)?|bun install|pip install|uv sync|poetry install|bundle install|npm run install:ci)\b/

const indentOf = (line: string) => line.length - line.trimStart().length

// The `run:` steps of a GitHub Actions workflow, in order, with their working
// directory. Line-based: enough for ordinary workflows, not a YAML parser.
export function stepsFromWorkflow(yaml: string): Step[] {
  const lines = yaml.split('\n')
  const steps: Step[] = []
  let defaultCwd = '.'
  let current: { name?: string; run?: string; cwd?: string; indent: number } | undefined
  let inSteps = false
  let stepsIndent = -1

  const flush = () => {
    if (current?.run && !INSTALL.test(current.run.trim())) {
      steps.push({ name: current.name ?? current.run.split('\n')[0]!, run: current.run, cwd: current.cwd ?? defaultCwd })
    }
    current = undefined
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    const indent = indentOf(line)

    if (inSteps && indent <= stepsIndent && !text.startsWith('-')) {
      flush()
      inSteps = false
    }
    if (/^steps:\s*$/.test(text)) {
      flush()
      inSteps = true
      stepsIndent = indent
      continue
    }
    const wd = text.match(/^working-directory:\s*(.+)$/)
    if (!inSteps) {
      if (wd) defaultCwd = wd[1]!.replace(/^['"]|['"]$/g, '')
      continue
    }

    const body = text.startsWith('- ') ? text.slice(2).trim() : text
    if (text.startsWith('- ')) {
      flush()
      current = { indent }
    }
    if (!current) continue

    const kv = body.match(/^([\w-]+):\s*(.*)$/)
    if (!kv) continue
    const [, key, value = ''] = kv
    if (key === 'name') current.name = value.replace(/^['"]|['"]$/g, '')
    if (key === 'working-directory') current.cwd = value.replace(/^['"]|['"]$/g, '')
    if (key === 'run') {
      if (value === '|' || value === '>' || value === '|-' || value === '>-') {
        const block: string[] = []
        const keyIndent = indentOf(line) + (text.startsWith('- ') ? 2 : 0)
        while (i + 1 < lines.length && (lines[i + 1]!.trim() === '' || indentOf(lines[i + 1]!) > keyIndent)) {
          block.push(lines[++i]!.trim())
        }
        current.run = block.filter(Boolean).join(value.startsWith('>') ? ' ' : '\n')
      } else {
        current.run = value.replace(/^['"]|['"]$/g, '')
      }
    }
  }
  flush()

  // Same command in two jobs runs once
  const seen = new Set<string>()

  return steps.filter(s => !seen.has(`${s.cwd}\0${s.run}`) && seen.add(`${s.cwd}\0${s.run}`))
}

// Fallback when there is no workflow: the usual check targets.
export function stepsFromMakefile(makefile: string): Step[] {
  const targets = new Set([...makefile.matchAll(/^([A-Za-z][\w-]*):/gm)].map(m => m[1]!))

  return ['lint', 'typecheck', 'check', 'test'].filter(t => targets.has(t)).map(t => ({ name: `make ${t}`, run: `make ${t}`, cwd: '.' }))
}

export function stepsFromPackage(pkg: { scripts?: Record<string, string> }, cwd: string): Step[] {
  const scripts = pkg.scripts ?? {}

  return ['lint', 'typecheck', 'test', 'build'].filter(s => s in scripts).map(s => ({ name: `npm run ${s}`, run: `npm run ${s}`, cwd }))
}

export type Check = { name: string; bucket: string; state?: string }

export type Verdict =
  | { kind: 'pass'; count: number }
  | { kind: 'none' }
  | { kind: 'pending'; names: string[] }
  | { kind: 'fail'; names: string[] }

export function judge(checks: readonly Check[]): Verdict {
  if (checks.length === 0) return { kind: 'none' }
  const failed = checks.filter(c => c.bucket === 'fail' || c.bucket === 'cancel').map(c => c.name)
  if (failed.length) return { kind: 'fail', names: failed }
  const pending = checks.filter(c => c.bucket === 'pending').map(c => c.name)
  if (pending.length) return { kind: 'pending', names: pending }

  return { kind: 'pass', count: checks.length }
}

// Heredoc bodies are text, not commands: drop each from its << to its terminator line, keeping the rest of the << line
const withoutHeredocs = (command: string) =>
  command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?^\s*\2\s*$/gm, '$3')
const withoutComments = (command: string) =>
  command.replace(/\\.|"(?:[^"\\]|\\.)*"|'[^']*'|(?<=^|[\s;&|()])#[^\n]*/g, t => (t.startsWith('#') ? '' : t))
// Quoted text (commit messages, echo arguments) is data, never a command.
// Blanks it but keeps its length, so offsets in the result index the original
const unquoted = (command: string) =>
  command.replace(/\\.|"(?:[^"\\]|\\.)*"|'[^']*'/g, q => (q.startsWith('\\') ? '__' : `"${' '.repeat(q.length - 2)}"`))

const wordsOf = (text: string) =>
  [...text.matchAll(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])+/g)].map(w => w[0].replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_, d, q) => d ?? q))

// `unknown`: a merge that doesn't say which GitHub PR it merges, so its CI can't be looked up
export type Merge = { selector?: string; repo?: string; cwd?: string; unknown?: true }

// Words that can stand before a command without changing what it is
const PREFIX = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time', 'command', 'exec', 'env', 'nohup', 'sudo'])
const VALUED = new Set([
  '-R', '--repo', '-t', '--subject', '-b', '--body', '-F', '--body-file', '-A', '--author-email', '--match-head-commit',
])
const API_VALUED = new Set([
  '-X', '--method', '-f', '--raw-field', '-F', '--field', '-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--input', '--hostname', '--cache',
])

// Splits arguments into positionals and flag values; redirections are neither
function readArgs(words: readonly string[], valued: ReadonlySet<string>) {
  const positional: string[] = []
  const flags = new Map<string, string>()
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    const long = w.match(/^(--[\w-]+)=([\s\S]*)$/)
    if (/^\d*[<>]/.test(w)) {
      if (/[<>]$/.test(w)) i++
    } else if (long) flags.set(long[1]!, long[2]!)
    else if (valued.has(w)) flags.set(w, words[++i] ?? '')
    else if (/^-[A-Za-z]./.test(w) && valued.has(w.slice(0, 2))) flags.set(w.slice(0, 2), w.slice(2).replace(/^=/, ''))
    else if (w.startsWith('-')) flags.set(w, '')
    else positional.push(w)
  }

  return { positional, flags }
}

// The merge one simple command performs. `--auto` is not one: GitHub merges once its own requirements pass.
function mergeOf(words: readonly string[], envRepo: string | undefined): Merge | undefined {
  if (!/(^|\/)gh$/.test(words[0] ?? '')) return undefined

  if (words[1] === 'api') {
    const { positional, flags } = readArgs(words.slice(2), API_VALUED)
    if (positional[0] === 'graphql') return words.some(w => /\bmergePullRequest\b/.test(w)) ? { unknown: true } : undefined
    // GET on the same path only asks whether the PR is merged
    if ((flags.get('-X') ?? flags.get('--method'))?.toUpperCase() !== 'PUT') return undefined
    const path = positional[0]?.match(/^(?:https:\/\/[^/]+\/|\/)?repos\/([^/]+)\/([^/]+)\/pulls\/([^/?]+)\/merge(?:\?|$)/)
    if (!path) return undefined
    const [, owner, repo, selector] = path

    // gh fills {owner}/{repo} in from the current repository
    return { selector, repo: owner!.startsWith('{') || repo!.startsWith('{') ? envRepo : `${owner}/${repo}` }
  }

  const { positional, flags } = readArgs(words.slice(1), VALUED)
  if (positional[0] !== 'pr' || positional[1] !== 'merge') return undefined
  if (['--help', '-h', '--auto', '--disable-auto'].some(f => flags.has(f) && flags.get(f) !== 'false')) return undefined

  return { selector: positional[2], repo: flags.get('-R') ?? flags.get('--repo') ?? envRepo }
}

// Every merge a shell command performs, in order, each with the folder its preceding `cd`s lead to.
// Not a shell: a merge inside a quoted string (`bash -c "…"`), a script file or xargs is not seen.
export function parseMerges(full: string): Merge[] {
  const command = withoutComments(withoutHeredocs(full).replace(/\\\n/g, ' '))
  const merges: Merge[] = []
  const outer: (string | undefined)[] = []
  let cwd: string | undefined

  for (const part of unquoted(command).matchAll(/[;&|\n()`]|[^;&|\n()`]+/g)) {
    // A subshell's cd ends with it
    if (part[0] === '(') outer.push(cwd)
    else if (part[0] === ')' && outer.length) cwd = outer.pop()

    const words = wordsOf(command.slice(part.index, part.index + part[0].length))
    let envRepo: string | undefined
    while (words.length && (PREFIX.has(words[0]!) || words[0] === 'timeout' || /^[A-Za-z_]\w*=/.test(words[0]!))) {
      const w = words.shift()!
      if (w === 'timeout') words.shift()
      if (w.startsWith('GH_REPO=')) envRepo = w.slice('GH_REPO='.length)
    }

    if (words[0] === 'cd') {
      const dir = words[1] ?? '~'
      cwd = cwd === undefined || /^(\/|~|\$)/.test(dir) ? dir : `${cwd}/${dir}`
      continue
    }
    const merge = mergeOf(words, envRepo)
    if (merge) merges.push({ ...merge, cwd })
  }

  return merges
}

// A merge tool from an MCP server: the GitHub connector's merge_pull_request, Linear's MergePullRequest.
export const MCP_MERGE = /(^|__)(merge_?pull_?request|merge_?pr|pull_?request_?merge)$/i

// Linear names a PR by its own id, which gh can't look up
export function mergeFromMcp(input: Record<string, unknown>): Merge {
  const number = input.pull_number ?? input.pullNumber ?? input.number ?? input.pr_number
  const owner = input.owner
  const repo = input.repo ?? input.repository
  if (number === undefined) return { unknown: true }

  return {
    selector: String(number),
    repo: typeof owner === 'string' && typeof repo === 'string' ? `${owner}/${repo}` : typeof repo === 'string' && repo.includes('/') ? repo : undefined,
  }
}
