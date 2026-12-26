import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countViolations, isPolicySource } from './verify-code-policy.mjs'

const count = (file, source, rule) => countViolations(file, source)[rule]

test('prototype-assign counts assignments to a prototype member', () => {
  const rule = 'prototype-assign'
  assert.equal(
    count('apps/web/src/a.ts', 'Manager.prototype.restore = () => {}', rule),
    1,
  )
  assert.equal(
    count(
      'packages/x/src/a.ts',
      "Object.defineProperty(Agent.prototype, 'sql', { value: 1 })",
      rule,
    ),
    1,
  )
  assert.equal(count('apps/web/src/a.ts', 'Thing.prototype = {}', rule), 1)
  assert.equal(count('apps/web/src/a.ts', "Thing['prototype'].x = 1", rule), 1)
  assert.equal(
    count('apps/web/src/a.ts', "Object['assign'](Thing.prototype, {})", rule),
    1,
  )
  assert.equal(
    count('apps/web/src/a.ts', "Reflect.set(Thing.prototype, 'x', 1)", rule),
    1,
  )
})

test('prototype-assign ignores reads and ordinary assignments', () => {
  const rule = 'prototype-assign'
  const source = `
    const restore = Manager.prototype.restore
    manager.restore = wrap(manager.restore)
    Object.assign(target, { a: 1 })
  `
  assert.equal(count('apps/web/src/a.ts', source, rule), 0)
})

test('package-imports-app counts package imports that resolve into apps/', () => {
  const rule = 'package-imports-app'
  const file = 'packages/agent-runtime/fixtures/worker.ts'
  assert.equal(
    count(file, "import { a } from '../../../apps/web/src/a'", rule),
    1,
  )
  assert.equal(
    count(file, "export { b } from '../../../apps/web/src/b'", rule),
    1,
  )
  assert.equal(count(file, "export * from '../../../apps/web/src/c'", rule), 1)
  assert.equal(
    count(file, "const m = await import('../../../apps/web/src/d')", rule),
    1,
  )
  assert.equal(
    count(file, "import Foo = require('../../../apps/web/src/e')", rule),
    1,
  )
  assert.equal(
    count(file, "type T = import('../../../apps/web/src/f').T", rule),
    1,
  )
  assert.equal(
    count(file, "const g = require('../../../apps/web/src/g')", rule),
    1,
  )
  assert.equal(count(file, "import { h } from '@garden/web/src/h'", rule), 1)
  assert.equal(count(file, "import web from '@garden/web'", rule), 1)
})

test('package-imports-app ignores package imports and app files', () => {
  const rule = 'package-imports-app'
  assert.equal(
    count(
      'packages/agent-runtime/src/a.ts',
      "import { b } from '../../brain/src/b'\nimport { z } from 'zod'\nimport { c } from '@garden/core'\nimport { w } from '@garden/webhooks'",
      rule,
    ),
    0,
  )
  assert.equal(
    count('apps/web/src/a.ts', "import { b } from '../../web/src/b'", rule),
    0,
  )
})

test('scans TypeScript and JavaScript sources but not declarations or generated files', () => {
  for (const name of ['a.ts', 'a.tsx', 'a.mts', 'a.cts', 'a.js', 'a.mjs'])
    assert.equal(isPolicySource(name), true, name)
  for (const name of ['a.d.ts', 'routeTree.gen.ts', 'a.json', 'a.md'])
    assert.equal(isPolicySource(name), false, name)
})

test('counts violations in a .mjs file', () => {
  assert.equal(
    count('packages/x/scripts/a.mjs', 'try { f() } catch {}', 'try-catch'),
    1,
  )
})

test('debug-leftover counts debugger and console.log in app and package source', () => {
  const rule = 'debug-leftover'
  assert.equal(count('apps/web/src/a.ts', 'debugger', rule), 1)
  assert.equal(count('packages/x/src/a.ts', 'console.log(1)', rule), 1)
  assert.equal(count('packages/x/src/a.ts', "console['log'](1)", rule), 1)
})

test('debug-leftover allows console output in scripts, fixtures, tests, and other levels', () => {
  const rule = 'debug-leftover'
  assert.equal(count('packages/x/scripts/a.ts', 'console.log(1)', rule), 0)
  assert.equal(count('packages/x/fixtures/a.ts', 'console.log(1)', rule), 0)
  assert.equal(count('apps/web/src/a.test.ts', 'console.log(1)', rule), 0)
  assert.equal(
    count('apps/web/src/a.ts', 'console.info(1); console.error(1)', rule),
    0,
  )
  assert.equal(count('apps/web/src/a.ts', 'logger.log(1)', rule), 0)
})

test('todo-without-issue counts unlinked markers in comments only', () => {
  const rule = 'todo-without-issue'
  assert.equal(count('apps/web/src/a.ts', '// TODO: fix this', rule), 1)
  assert.equal(count('apps/web/src/a.ts', '/* FIXME later */', rule), 1)
  assert.equal(
    count('apps/web/src/a.ts', '// TODO(#580): wire the stream', rule),
    0,
  )
  assert.equal(
    count(
      'apps/web/src/a.ts',
      '// TODO https://github.com/Flow-Research/garden/issues/580',
      rule,
    ),
    0,
  )
  assert.equal(count('apps/web/src/a.ts', "const s = 'TODO'", rule), 0)
  assert.equal(count('apps/web/src/a.ts', '// todos list view', rule), 0)
})
