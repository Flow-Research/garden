import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'

/**
 * Ratchet for Garden code rules that oxlint cannot express.
 *
 * Counts `try/catch`, `useEffect`, type-escape casts (`as any`,
 * `as unknown as T`), assignments to a `prototype`, `packages/*` imports
 * of `apps/*`, leftover `debugger` / `console.log`, and TODOs without an
 * issue link per file, and compares the counts to
 * `scripts/code-policy-baseline.json`. CI fails when a file gains a
 * violation, and also when a file drops below its baseline, so the
 * baseline only ever shrinks. Run `pnpm verify:code-policy --update`
 * after removing violations; it refuses to raise any count. When the
 * measurement itself changes, delete the baseline file and run `--update`
 * to re-record it, so the full rewrite shows up in review.
 */

const roots = ['apps', 'packages', 'workers']
const skipDirs = new Set([
  'node_modules',
  'dist',
  '.output',
  '.tanstack',
  '.turbo',
  '.wrangler',
])
const baselinePath = path.resolve('scripts/code-policy-baseline.json')

export const rules = {
  'try-catch':
    'Use Result.try / Result.tryPromise from better-result instead of try/catch.',
  'use-effect':
    'useEffect is banned. Use a loader, server function, event handler, subscription, or derived state.',
  'type-escape':
    'Do not escape the type system with `as any` or `as unknown as T`. Validate with Zod at the boundary or fix the type.',
  'prototype-assign':
    'Do not assign to a prototype (monkey-patching SDK or built-in methods). Use the SDK hook or wrap the call site.',
  'package-imports-app':
    'Packages must not import from apps/*. Move the shared code into a package.',
  'debug-leftover':
    'Remove `debugger` and `console.log` left from debugging. Use `console.info` or a logger for output that should stay.',
  'todo-without-issue':
    'Link a TODO, FIXME, or XXX to its issue (`#123` or the issue URL), or remove it.',
}

/** Scripts, fixtures, and tests may print with `console.log`. */
function allowsConsoleLog(file) {
  return (
    /(^|\/)(scripts|fixtures)\//.test(file) ||
    /\.test\.[cm]?[jt]sx?$/.test(file)
  )
}

const todoMarker = /\b(TODO|FIXME|XXX)\b/
const issueLink = /#\d+|https?:\/\/\S+\/issues\/\d+/

function listSources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory())
      return skipDirs.has(entry.name) ? [] : listSources(full)
    return isPolicySource(entry.name) ? [full] : []
  })
}

/** Whether the ratchet scans a file with this name. */
export function isPolicySource(name) {
  return (
    /\.(ts|tsx|mts|cts|js|mjs)$/.test(name) &&
    !name.endsWith('.d.ts') &&
    !name.endsWith('.gen.ts')
  )
}

const escapeTypes = new Set(['TSAnyKeyword', 'TSUnknownKeyword'])

function unwrapParens(node) {
  return node.type === 'ParenthesizedExpression'
    ? unwrapParens(node.expression)
    : node
}

/**
 * Local names that refer to React's `useEffect` (aliased named imports) and
 * to the React module itself (default or namespace imports), so the visitor
 * counts call sites rather than imports.
 */
function reactBindings(program) {
  const effectNames = new Set()
  const moduleNames = new Set()
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration') continue
    if (statement.source.value !== 'react') continue
    for (const specifier of statement.specifiers) {
      if (specifier.type === 'ImportSpecifier') {
        if (specifier.imported.name === 'useEffect') {
          effectNames.add(specifier.local.name)
        }
      } else {
        moduleNames.add(specifier.local.name)
      }
    }
  }
  return { effectNames, moduleNames }
}

function isEffectCall(callee, { effectNames, moduleNames }) {
  if (callee.type === 'Identifier') return effectNames.has(callee.name)
  return (
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    moduleNames.has(callee.object.name) &&
    callee.property.name === 'useEffect'
  )
}

/** A member's property name, for both `a.name` and `a['name']`. */
function memberName(node) {
  if (node?.type !== 'MemberExpression') return undefined
  if (!node.computed) return node.property.name
  return node.property.type === 'Literal' ? node.property.value : undefined
}

function isPrototypeMember(node) {
  return (
    memberName(node) === 'prototype' || memberName(node?.object) === 'prototype'
  )
}

function isPrototypeAssignment(node) {
  if (node.type === 'AssignmentExpression') return isPrototypeMember(node.left)
  return (
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    ((node.callee.object.name === 'Object' &&
      ['defineProperty', 'defineProperties', 'assign'].includes(
        memberName(node.callee),
      )) ||
      (node.callee.object.name === 'Reflect' &&
        ['set', 'defineProperty'].includes(memberName(node.callee)))) &&
    isPrototypeMember(node.arguments[0])
  )
}

/** The module specifier literal of an import-like node, if it has one. */
function moduleSpecifier(node) {
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
    case 'ImportExpression':
      return node.source
    case 'TSImportEqualsDeclaration':
      return node.moduleReference?.expression
    case 'TSImportType':
      return node.argument?.literal
    case 'CallExpression':
      return node.callee.type === 'Identifier' && node.callee.name === 'require'
        ? node.arguments[0]
        : undefined
    default:
      return undefined
  }
}

/** Workspace package names of the apps, such as `@garden/web`. */
const appPackageNames = existsSync('apps')
  ? readdirSync('apps', { withFileTypes: true })
      .filter((entry) => existsSync(`apps/${entry.name}/package.json`))
      .map(
        (entry) =>
          JSON.parse(readFileSync(`apps/${entry.name}/package.json`, 'utf8'))
            .name,
      )
  : []

function importsApp(file, node) {
  const source = moduleSpecifier(node)
  if (source?.type !== 'Literal' || typeof source.value !== 'string')
    return false
  if (!source.value.startsWith('.'))
    return appPackageNames.some(
      (name) => source.value === name || source.value.startsWith(`${name}/`),
    )
  const target = path.posix.normalize(
    path.posix.join(path.posix.dirname(file), source.value),
  )
  return target.startsWith('apps/')
}

/**
 * Counts each rule's violations in one source file. `file` is the
 * repo-relative path with `/` separators; it picks the parser dialect and
 * decides whether the package-import rule applies.
 */
export function countViolations(file, source) {
  const { program, comments } = parseSync(file, source)
  const bindings = reactBindings(program)
  const counts = Object.fromEntries(Object.keys(rules).map((rule) => [rule, 0]))
  const inPackage = file.startsWith('packages/')
  const consoleLogAllowed = allowsConsoleLog(file)
  counts['todo-without-issue'] = comments.filter(
    (comment) =>
      todoMarker.test(comment.value) && !issueLink.test(comment.value),
  ).length
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (!node || typeof node.type !== 'string') return
    if (node.type === 'TryStatement' && node.handler) counts['try-catch'] += 1
    if (node.type === 'CallExpression' && isEffectCall(node.callee, bindings)) {
      counts['use-effect'] += 1
    }
    if (node.type === 'TSAsExpression') {
      const inner = unwrapParens(node.expression)
      const doubleCast =
        inner.type === 'TSAsExpression' &&
        escapeTypes.has(inner.typeAnnotation.type)
      if (node.typeAnnotation.type === 'TSAnyKeyword' || doubleCast)
        counts['type-escape'] += 1
    }
    if (isPrototypeAssignment(node)) counts['prototype-assign'] += 1
    if (inPackage && importsApp(file, node)) counts['package-imports-app'] += 1
    if (node.type === 'DebuggerStatement') counts['debug-leftover'] += 1
    if (
      !consoleLogAllowed &&
      node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' &&
      node.callee.object.type === 'Identifier' &&
      node.callee.object.name === 'console' &&
      memberName(node.callee) === 'log'
    )
      counts['debug-leftover'] += 1
    for (const [key, value] of Object.entries(node)) {
      if (key !== 'parent' && value && typeof value === 'object') visit(value)
    }
  }
  visit(program)
  return counts
}

function measure() {
  const current = Object.fromEntries(
    Object.keys(rules).map((rule) => [rule, {}]),
  )
  for (const file of roots.flatMap(listSources).sort()) {
    const relative = file.split(path.sep).join('/')
    const counts = countViolations(relative, readFileSync(file, 'utf8'))
    for (const [rule, count] of Object.entries(counts)) {
      if (count > 0) current[rule][relative] = count
    }
  }
  return current
}

function main() {
  const current = measure()
  const updating = process.argv.includes('--update')
  if (!existsSync(baselinePath) && !updating) {
    console.error('Missing baseline. Run `pnpm verify:code-policy --update`.')
    return process.exit(1)
  }
  const baseline = existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, 'utf8'))
    : current
  const added = []
  const stale = []
  for (const [rule, message] of Object.entries(rules)) {
    const files = new Set([
      ...Object.keys(current[rule]),
      ...Object.keys(baseline[rule] ?? {}),
    ])
    for (const file of files) {
      const now = current[rule][file] ?? 0
      const allowed = baseline[rule]?.[file] ?? 0
      if (now > allowed) {
        added.push(`${file}: ${rule} ${allowed} -> ${now}. ${message}`)
      }
      if (now < allowed) stale.push(`${file}: ${rule} ${allowed} -> ${now}`)
    }
  }

  if (added.length > 0) {
    console.error(
      `New code-policy violations:\n${added.map((line) => `  ${line}`).join('\n')}`,
    )
    return process.exit(1)
  }

  if (updating) {
    writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`)
    for (const rule of Object.keys(rules)) {
      const total = Object.values(current[rule]).reduce((sum, n) => sum + n, 0)
      process.stdout.write(`${rule}: ${total}\n`)
    }
    return process.exit(0)
  }

  if (stale.length > 0) {
    console.error(
      `Violations removed; lock in the lower baseline with \`pnpm verify:code-policy --update\`:\n${stale.map((line) => `  ${line}`).join('\n')}`,
    )
    return process.exit(1)
  }
  process.stdout.write('Code policy baseline holds.\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
