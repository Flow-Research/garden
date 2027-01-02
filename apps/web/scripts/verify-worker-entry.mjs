import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const MAX_POSITIONS_PER_FILE = 20

function parse(path) {
  const text = readFileSync(path, 'utf8')
  const result = parseSync(path, text)
  const [error] = result.errors
  assert.equal(error, undefined, `Cannot parse ${path}: ${error?.message}`)
  const { staticImports, staticExports } = result.module
  const specifiers = [
    ...staticImports.map((item) => item.moduleRequest.value),
    ...staticExports.flatMap(({ entries }) =>
      entries.flatMap((entry) => entry.moduleRequest?.value ?? []),
    ),
  ]
  // Building the syntax tree of a large bundle takes seconds, so only the
  // modules that need one pay for it.
  return {
    path,
    text,
    specifiers,
    get program() {
      return result.program
    },
  }
}

/** Every module the Worker loads at startup: static imports, not `import()`. */
export function startupModules(directory) {
  const modules = new Map()
  const queue = [resolve(directory, 'index.js')]
  for (const path of queue) {
    if (modules.has(path)) continue
    assert.ok(existsSync(path), `Unresolved Worker import: ${path}`)
    const module = parse(path)
    modules.set(path, module)
    for (const specifier of module.specifiers)
      if (specifier.startsWith('.'))
        queue.push(resolve(dirname(path), specifier))
  }
  return modules
}

/**
 * V8 stores a module at one byte per character until it meets one above
 * U+00FF, then at two bytes for the whole file.
 */
export function wideCharacters(text) {
  return text.split('\n').flatMap((line, index) =>
    [...line.matchAll(/[\u0100-\u{10ffff}]/gu)].map((match) => ({
      line: index + 1,
      column: match.index + 1,
      codePoint: `U+${match[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
      context: line.slice(Math.max(0, match.index - 20), match.index + 20),
    })),
  )
}

/** Maps each top-level class variable to the `.name` its class reports. */
function classNames(program) {
  const names = new Map()
  const assign = (target, value) => {
    // An anonymous class takes the name of the variable it is assigned to.
    if (value?.type === 'ClassExpression' && target.type === 'Identifier')
      names.set(target.name, value.id?.name ?? target.name)
  }
  const evaluate = (node) => {
    if (node.type === 'SequenceExpression') node.expressions.forEach(evaluate)
    if (node.type === 'AssignmentExpression') assign(node.left, node.right)
    // Rolldown's `keepNames` helper, used when it renames a class.
    if (node.type === 'CallExpression' && node.callee.name === '__name')
      names.set(node.arguments[0].name, node.arguments[1].value)
  }
  for (const statement of program.body) {
    const node = statement.declaration ?? statement
    if (node.type === 'ClassDeclaration' && node.id)
      names.set(node.id.name, node.id.name)
    if (node.type === 'VariableDeclaration')
      for (const { id, init } of node.declarations) assign(id, init)
    if (node.type === 'ExpressionStatement') evaluate(node.expression)
  }
  return names
}

/**
 * Follows an export through re-exports and imports to its class, and returns
 * the `.name` that class reports. Undefined when no class is found.
 */
export function exportedClassName(modules, path, exportName) {
  const { program } = modules.get(path)
  const follow = (specifier, name) =>
    specifier.startsWith('.')
      ? exportedClassName(modules, resolve(dirname(path), specifier), name)
      : undefined

  for (const node of program.body) {
    if (node.type !== 'ExportNamedDeclaration') continue
    const specifier = node.specifiers.find(
      ({ exported }) => exported.name === exportName,
    )
    if (!specifier) continue
    if (node.source) return follow(node.source.value, specifier.local.name)

    const local = specifier.local.name
    for (const { type, source, specifiers } of program.body) {
      if (type !== 'ImportDeclaration') continue
      const imported = specifiers.find((item) => item.local.name === local)
      if (imported) return follow(source.value, imported.imported?.name)
    }
    return classNames(program).get(local)
  }
  return undefined
}

/** Classes the Worker entry exports: Durable Objects, facets and Workflows. */
export function exportedClassNames() {
  return parse(resolve(appRoot, 'src/server.ts')).program.body.flatMap((node) =>
    node.type === 'ExportNamedDeclaration' && node.exportKind !== 'type'
      ? node.specifiers.map((specifier) => specifier.exported.name)
      : [],
  )
}

export function verifyDirectory(directory, expected = exportedClassNames()) {
  const modules = startupModules(directory)
  const entry = resolve(directory, 'index.js')

  // Codemode 0.4 moved execute-tool persistence into a Worker facet resolved
  // from `ctx.exports`. TypeScript and Vite both succeed when that runtime
  // export is absent, so inspect the final Worker artifact.
  // Reference: installed `@cloudflare/codemode/docs/vite-plugin.md`.
  const exported = modules
    .get(entry)
    .program.body.flatMap((node) =>
      (node.specifiers ?? []).map((specifier) => specifier.exported?.name),
    )
  assert.ok(
    exported.includes('CodemodeRuntime'),
    'Worker bundle must export CodemodeRuntime for createExecuteTool()',
  )

  const report = [...modules.values()].flatMap(({ path, text }) => {
    const hits = wideCharacters(text)
    if (hits.length === 0) return []
    const hidden = hits.length - MAX_POSITIONS_PER_FILE
    return [
      `${relative(directory, path)}: ${hits.length}`,
      ...hits
        .slice(0, MAX_POSITIONS_PER_FILE)
        .map(
          (hit) =>
            `  ${hit.line}:${hit.column} ${hit.codePoint} in ${JSON.stringify(hit.context)}`,
        ),
      ...(hidden > 0 ? [`  and ${hidden} more`] : []),
    ]
  })
  assert.equal(
    report.length,
    0,
    `Characters above U+00FF double the memory of these startup files. Write them as escapes in the source:\n${report.join('\n')}`,
  )

  // The Agents SDK finds a sub-agent's class by `constructor.name`.
  const lost = expected.filter(
    (name) => exportedClassName(modules, entry, name) !== name,
  )
  assert.deepEqual(lost, [], `Worker classes lost their name: ${lost}`)

  return { files: modules.size, classes: expected.length }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { files, classes } = verifyDirectory(resolve(appRoot, 'dist/server'))
  console.log(
    `worker entry passed: CodemodeRuntime is exported, ${files} startup files hold one-byte text, ${classes} classes keep their names`,
  )
}
