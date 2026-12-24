import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { exportedClassNames, verifyDirectory } from './verify-worker-entry.mjs'

const temporary = mkdtempSync(join(os.tmpdir(), 'garden-worker-entry-'))
after(() => rmSync(temporary, { force: true, recursive: true }))

const entry =
  'var AgentDO=class extends Object{};class x{}export{AgentDO,x as CodemodeRuntime};'

function verify(name, files) {
  const directory = join(temporary, name)
  for (const [path, text] of Object.entries({ 'index.js': entry, ...files })) {
    mkdirSync(dirname(join(directory, path)), { recursive: true })
    writeFileSync(join(directory, path), text)
  }
  return verifyDirectory(directory, ['AgentDO'])
}

test('a clean startup graph passes', () => {
  const files = {
    'index.js': `import"./assets/a.js";${entry}`,
    'assets/a.js': 'export*from"./b.js"',
    'assets/b.js': 'const latin="caf\u00e9"',
  }
  assert.deepEqual(verify('clean', files), { files: 3, classes: 1 })
})

test('a wide character in a startup file fails with its file and position', () => {
  const files = {
    'index.js': `import"./assets/a.js";${entry}`,
    'assets/a.js': 'const a=1\nconst b=String.raw`\u2550`',
  }
  assert.throws(
    () => verify('wide', files),
    /assets\/a\.js: 1\n {2}2:20 U\+2550/,
  )
})

test('a wide character in a file loaded on demand passes', () => {
  const files = {
    'index.js': `import("./lazy.js");${entry}`,
    'lazy.js': 'const b="\u2550"',
  }
  assert.equal(verify('lazy', files).files, 1)
})

test('a missing startup file fails', () => {
  const files = { 'index.js': `import"./gone.js";${entry}` }
  assert.throws(() => verify('gone', files), /Unresolved Worker import/)
})

test('a missing CodemodeRuntime export fails', () => {
  const files = { 'index.js': entry.replace(',x as CodemodeRuntime', '') }
  assert.throws(() => verify('codemode', files), /export CodemodeRuntime/)
})

test('a class that lost its name fails, even when its export alias is right', () => {
  const files = {
    'index.js':
      'var a=class extends Object{};class x{}export{a as AgentDO,x as CodemodeRuntime};',
  }
  assert.throws(() => verify('renamed', files), /lost their name: AgentDO/)
})

test('an unrelated class with the right name does not hide a lost one', () => {
  const files = {
    'index.js':
      'class AgentDO{}class a{}new AgentDO;export{a as AgentDO,a as CodemodeRuntime};',
  }
  assert.throws(() => verify('unrelated', files), /lost their name: AgentDO/)
})

test('a class is found through imports and re-exports', () => {
  const files = {
    'index.js':
      'import{t as e}from"./a.js";export{e as AgentDO,e as CodemodeRuntime};',
    'a.js': 'export{n as t}from"./b.js"',
    'b.js': 'var r=class AgentDO{};export{r as n}',
  }
  assert.equal(verify('imported', files).files, 3)
})

test('a renamed class passes when the bundler restores its name', () => {
  const files = {
    'index.js':
      'var a=class extends Object{};__name(a,"AgentDO");class x{}export{a as AgentDO,x as CodemodeRuntime};',
  }
  assert.equal(verify('restored', files).classes, 1)
})

test('the class list covers exports that share one statement', () => {
  const names = exportedClassNames()
  for (const name of ['AgentDO', 'ChatSubAgent', 'ExecutorMcpSession'])
    assert.ok(names.includes(name), name)
})
