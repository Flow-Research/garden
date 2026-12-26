import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Fails when a test suite gated on an environment variable is not run by CI.
 *
 * A `describe.skipIf(process.env.X !== '1')` suite passes silently wherever X
 * is unset, so a suite that no CI job runs with X set never runs at all. This
 * script finds every such gate in test files and requires one of:
 *
 * - a step in `.github/workflows/ci.yml` whose `env` sets X to the gate's
 *   value and whose `run` command runs the file, either by naming it or by
 *   running its whole package (`pnpm --filter <pkg> test` or
 *   `pnpm --filter <pkg> exec vitest run` with no file arguments);
 * - an entry in `scripts/gated-suites-allowlist.json` with a reason.
 *
 * Run with `pnpm verify:gated-suites`.
 */

const gatePattern =
  /\.skipIf\(\s*process\.env\.([A-Z0-9_]+)\s*!==\s*['"]([^'"]*)['"]\s*\)/g
const testFilePattern = /\.test\.(?:[cm]?[jt]s|tsx)$/
const skippedDirs = new Set(['node_modules', 'dist', '.git', '.turbo'])

/** Lists repo-relative test files under the workspace package roots. */
export function listTestFiles(root) {
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (skippedDirs.has(entry)) continue
      const full = path.join(dir, entry)
      if (statSync(full).isDirectory()) walk(full)
      else if (testFilePattern.test(entry))
        files.push(path.relative(root, full))
    }
  }
  for (const top of ['apps', 'packages', 'workers', 'scripts']) {
    const dir = path.join(root, top)
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir)
  }
  return files.sort()
}

/** Returns each `{ env, value }` gate found in a test file's source. */
export function findGates(source) {
  return [...source.matchAll(gatePattern)].map(([, env, value]) => ({
    env,
    value,
  }))
}

/**
 * Reads the steps of a workflow file: each step's `env` map and `run` text.
 * Handles the block style used in this repo's workflows, not general YAML.
 */
export function parseWorkflowSteps(yaml) {
  const steps = []
  let step
  let block
  let blockIndent = 0
  for (const line of yaml.split('\n')) {
    const indent = line.length - line.trimStart().length
    let text = line.trim()
    if (/^- (?:name|run|uses|id|if|env|with):/.test(text)) {
      step = { env: {}, run: '' }
      steps.push(step)
      block = undefined
      text = text.slice(2)
      if (text.startsWith('name:')) continue
    }
    if (!step || text === '' || text.startsWith('#')) continue
    if (block && indent > blockIndent) {
      if (block === 'env') {
        const match = /^([A-Z0-9_]+):\s*['"]?([^'"]*)['"]?\s*$/.exec(text)
        if (match) step.env[match[1]] = match[2]
      } else step.run += `${text}\n`
      continue
    }
    block = undefined
    if (text === 'env:') {
      block = 'env'
      blockIndent = indent
    } else if (/^run:\s*\|/.test(text)) {
      block = 'run'
      blockIndent = indent
    } else if (text.startsWith('run:')) step.run += `${text.slice(4).trim()}\n`
  }
  return steps
}

/** Maps workspace package names to their repo-relative directories. */
export function readPackageDirs(root) {
  const dirs = new Map()
  for (const top of ['apps', 'packages', 'workers']) {
    const base = path.join(root, top)
    if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) continue
    for (const entry of readdirSync(base)) {
      const manifest = path.join(base, entry, 'package.json')
      if (!statSync(manifest, { throwIfNoEntry: false })) continue
      const { name } = JSON.parse(readFileSync(manifest, 'utf8'))
      dirs.set(name, `${top}/${entry}`)
    }
  }
  return dirs
}

/** Returns the repo-relative files or package directories a run command covers. */
export function coveredTargets(run, packageDirs) {
  const targets = []
  const commandPattern =
    /pnpm --filter (\S+) (?:test|exec vitest run)\b((?:[ \t]+\S+)*)/g
  // GitHub expressions such as `${{ matrix.shard }}` contain spaces; drop them
  // so they are not read as file arguments.
  const command = run.replace(/\$\{\{[^}]*\}\}/g, '')
  for (const [, pkg, args = ''] of command.matchAll(commandPattern)) {
    const dir = packageDirs.get(pkg)
    if (!dir) continue
    const files = args
      .trim()
      .split(/\s+/)
      .filter((arg) => arg !== '' && !arg.startsWith('-'))
    if (files.length === 0) targets.push(`${dir}/`)
    else for (const file of files) targets.push(`${dir}/${file}`)
  }
  return targets
}

/** Returns one problem string per gated suite that CI does not run. */
export function findUncoveredGates({
  gatedFiles,
  steps,
  packageDirs,
  allowlist,
}) {
  const problems = []
  for (const { file, env, value } of gatedFiles) {
    const allowed = allowlist.some(
      (entry) => entry.file === file && entry.env === env,
    )
    if (allowed) continue
    const covered = steps.some(
      (step) =>
        step.env[env] === value &&
        coveredTargets(step.run, packageDirs).some((target) =>
          target.endsWith('/') ? file.startsWith(target) : target === file,
        ),
    )
    if (!covered)
      problems.push(
        `${file}: skipped unless ${env}=${value}, and no CI step runs it with ${env}=${value}. Add a CI step or an allowlist entry with a reason in scripts/gated-suites-allowlist.json.`,
      )
  }
  return problems
}

/** Returns allowlist entries that are malformed or no longer match a gate. */
export function findStaleAllowlistEntries(allowlist, gatedFiles) {
  return allowlist
    .filter(
      (entry) =>
        typeof entry.reason !== 'string' ||
        entry.reason.trim() === '' ||
        !gatedFiles.some(
          (gate) => gate.file === entry.file && gate.env === entry.env,
        ),
    )
    .map(
      (entry) =>
        `${entry.file} (${entry.env}): allowlist entry needs a reason and must match a gated suite.`,
    )
}

function main() {
  const root = process.cwd()
  const gatedFiles = listTestFiles(root).flatMap((file) =>
    findGates(readFileSync(path.join(root, file), 'utf8')).map((gate) => ({
      file,
      ...gate,
    })),
  )
  const steps = parseWorkflowSteps(
    readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'),
  )
  const allowlist = JSON.parse(
    readFileSync(
      path.join(root, 'scripts/gated-suites-allowlist.json'),
      'utf8',
    ),
  )
  const problems = [
    ...findUncoveredGates({
      gatedFiles,
      steps,
      packageDirs: readPackageDirs(root),
      allowlist,
    }),
    ...findStaleAllowlistEntries(allowlist, gatedFiles),
  ]
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem)
    process.exit(1)
  }
  process.stdout.write(
    `${gatedFiles.length} gated test suites are run by CI or allowlisted.\n`,
  )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
