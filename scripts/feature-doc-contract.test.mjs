import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { featureDocFailures } from './feature-doc-contract.mjs'

const manifest = {
  docs: {
    projects: { title: 'Projects', watches: ['packages/server/src/projects/'] },
    teams: { title: 'Teams', watches: ['apps/web/src/lib/server/teams.ts'] },
  },
}
const projectCode = 'packages/server/src/projects/service.ts'
const check = (files, body = '') =>
  featureDocFailures({ files, body, manifest })

test('changes outside watched code need no doc update', () => {
  assert.deepEqual(check(['apps/web/src/routes/index.tsx']), [])
})

test('watched change without its doc fails and names both ways out', () => {
  const failures = check([projectCode])
  assert.equal(failures.length, 1)
  assert.match(failures[0], /docs\/concepts\/features\/projects\.md/)
  assert.match(failures[0], /Docs: not affected \(projects\)/)
})

test('watched change with its doc updated passes', () => {
  assert.deepEqual(
    check([projectCode, 'docs/concepts/features/projects.md']),
    [],
  )
})

test('a named excuse with a reason passes; without a reason it fails', () => {
  assert.deepEqual(
    check([projectCode], 'Docs: not affected (projects) — renames a variable'),
    [],
  )
  assert.equal(check([projectCode], 'Docs: not affected (projects)').length, 1)
})

test('an excuse for one doc does not excuse another', () => {
  const failures = check(
    [projectCode, 'apps/web/src/lib/server/teams.ts'],
    'Docs: not affected (projects) — renames a variable',
  )
  assert.equal(failures.length, 1)
  assert.match(failures[0], /teams/)
})

test('the real manifest covers every feature doc and watches only real paths', () => {
  const dir = new URL('../docs/concepts/features/', import.meta.url)
  const real = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'))
  const docs = readdirSync(dir)
    .filter((file) => file.endsWith('.md'))
    .map((file) => file.slice(0, -3))
    .sort()
  assert.deepEqual(Object.keys(real.docs).sort(), docs)
  const root = new URL('../', import.meta.url)
  for (const [name, { watches }] of Object.entries(real.docs)) {
    for (const watch of watches) {
      assert.ok(
        existsSync(new URL(watch, root)),
        `${name}: ${watch} does not exist`,
      )
    }
  }
})
