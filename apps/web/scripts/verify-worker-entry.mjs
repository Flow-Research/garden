import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync, Visitor } from 'oxc-parser'

const appRoot = fileURLToPath(new URL('..', import.meta.url))
const MAX_POSITIONS_PER_FILE = 20

function parse(path) {
  const text = readFileSync(path, 'utf8')
  const { program, errors } = parseSync(path, text)
  assert.equal(errors.length, 0, `Cannot parse ${path}: ${errors[0]?.message}`)
  return { path, text, program }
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
    for (const node of module.program.body) {
      const specifier = node.source?.value
      if (specifier?.startsWith('.'))
        queue.push(resolve(dirname(path), specifier))
    }
  }
  return [...modules.values()]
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

/** Names that classes in these modules report as `.name` when they run. */
export function runtimeClassNames(modules) {
  const names = new Set()
  const isClass = (node) => node?.type === 'ClassExpression'
  const add = (target, value) => {
    // An anonymous class takes the name of the variable it is assigned to.
    if (isClass(value) && !value.id && target.type === 'Identifier')
      names.add(target.name)
  }
  const visitor = new Visitor({
    ClassDeclaration: (node) => node.id && names.add(node.id.name),
    ClassExpression: (node) => node.id && names.add(node.id.name),
    VariableDeclarator: (node) => add(node.id, node.init),
    AssignmentExpression: (node) => add(node.left, node.right),
    CallExpression: (node) => {
      // Rolldown's `keepNames` helper, used when it renames a class.
      if (node.callee.name === '__name') names.add(node.arguments[1]?.value)
    },
  })
  for (const { program } of modules) visitor.visit(program)
  return names
}

/** Classes the Worker entry exports: Durable Objects, facets and Workflows. */
export function exportedClassNames() {
  return parse(resolve(appRoot, 'src/server.ts')).program.body.flatMap((node) =>
    node.type === 'ExportNamedDeclaration' && node.exportKind !== 'type'
      ? node.specifiers.map((specifier) => specifier.exported.name)
      : [],
  )
}

export function verifyDirectory(directory, classNames = exportedClassNames()) {
  const modules = startupModules(directory)

  // Codemode 0.4 moved execute-tool persistence into a Worker facet resolved
  // from `ctx.exports`. TypeScript and Vite both succeed when that runtime
  // export is absent, so inspect the final Worker artifact.
  // Reference: installed `@cloudflare/codemode/docs/vite-plugin.md`.
  const exported = modules[0].program.body.flatMap((node) =>
    (node.specifiers ?? []).map((specifier) => specifier.exported?.name),
  )
  assert.ok(
    exported.includes('CodemodeRuntime'),
    'Worker bundle must export CodemodeRuntime for createExecuteTool()',
  )

  const report = modules.flatMap(({ path, text }) => {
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
  const kept = runtimeClassNames(modules)
  const lost = classNames.filter((name) => !kept.has(name))
  assert.deepEqual(lost, [], `Worker classes lost their name: ${lost}`)

  return { files: modules.length, classes: classNames.length }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { files, classes } = verifyDirectory(resolve(appRoot, 'dist/server'))
  console.log(
    `worker entry passed: CodemodeRuntime is exported, ${files} startup files hold one-byte text, ${classes} classes keep their names`,
  )
}
