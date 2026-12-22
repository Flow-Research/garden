import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  coveredTargets,
  findGates,
  findStaleAllowlistEntries,
  findUncoveredGates,
  parseWorkflowSteps,
} from './verify-gated-suites.mjs'

const packageDirs = new Map([
  ['@garden/web', 'apps/web'],
  ['@garden/agent-runtime', 'packages/agent-runtime'],
])

const workflow = `
jobs:
  web:
    steps:
      - name: Test
        env:
          GARDEN_ITEST_HELIX: '1'
        run: pnpm --filter @garden/web exec vitest run --shard=\${{ matrix.shard }}/2
  auth:
    steps:
      - name: Test
        env:
          GARDEN_ITEST_HELIX: '1'
        run: pnpm --filter @garden/agent-runtime exec vitest run src/auth.integration.test.ts
      - name: Unrelated
        run: |
          pnpm --filter @garden/agent-runtime test
`

const gate = (file) => ({ file, env: 'GARDEN_ITEST_HELIX', value: '1' })

test('finds skipIf gates on environment variables', () => {
  // Built from parts so this file is not itself read as a gated suite.
  const skipIf = '.skipIf(process.env.'
  const source = `describe${skipIf}GARDEN_ITEST_HELIX !== '1')('x', () => {})
it${skipIf}GARDEN_ITEST_OLLAMA !== "1")('y', () => {})`
  assert.deepEqual(findGates(source), [
    { env: 'GARDEN_ITEST_HELIX', value: '1' },
    { env: 'GARDEN_ITEST_OLLAMA', value: '1' },
  ])
})

test('reads step env and run, ignoring GitHub expressions in arguments', () => {
  const steps = parseWorkflowSteps(workflow)
  assert.equal(steps.length, 3)
  assert.deepEqual(steps[0].env, { GARDEN_ITEST_HELIX: '1' })
  assert.deepEqual(coveredTargets(steps[0].run, packageDirs), ['apps/web/'])
  assert.deepEqual(coveredTargets(steps[1].run, packageDirs), [
    'packages/agent-runtime/src/auth.integration.test.ts',
  ])
  assert.deepEqual(steps[2].env, {})
})

test('passes when a step runs the gated file or its whole package with the env set', () => {
  const problems = findUncoveredGates({
    gatedFiles: [
      gate('apps/web/src/a.integration.test.ts'),
      gate('packages/agent-runtime/src/auth.integration.test.ts'),
    ],
    steps: parseWorkflowSteps(workflow),
    packageDirs,
    allowlist: [],
  })
  assert.deepEqual(problems, [])
})

test('fails when the only step running the package does not set the env', () => {
  const problems = findUncoveredGates({
    gatedFiles: [gate('packages/agent-runtime/src/other.integration.test.ts')],
    steps: parseWorkflowSteps(workflow),
    packageDirs,
    allowlist: [],
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /other\.integration\.test\.ts/)
})

test('fails when the env is set to a different value than the gate expects', () => {
  const problems = findUncoveredGates({
    gatedFiles: [
      { ...gate('apps/web/src/a.integration.test.ts'), value: 'yes' },
    ],
    steps: parseWorkflowSteps(workflow),
    packageDirs,
    allowlist: [],
  })
  assert.equal(problems.length, 1)
})

test('an allowlist entry with a reason covers a gated suite', () => {
  const gatedFiles = [
    gate('packages/agent-runtime/src/other.integration.test.ts'),
  ]
  const allowlist = [
    { ...gatedFiles[0], reason: 'Needs a local service CI does not run.' },
  ]
  assert.deepEqual(
    findUncoveredGates({
      gatedFiles,
      steps: [],
      packageDirs,
      allowlist,
    }),
    [],
  )
  assert.deepEqual(findStaleAllowlistEntries(allowlist, gatedFiles), [])
})

test('rejects allowlist entries without a reason or without a matching gate', () => {
  const gatedFiles = [gate('apps/web/src/a.integration.test.ts')]
  const problems = findStaleAllowlistEntries(
    [
      {
        file: 'apps/web/src/a.integration.test.ts',
        env: 'GARDEN_ITEST_HELIX',
        reason: '',
      },
      {
        file: 'apps/web/src/gone.test.ts',
        env: 'GARDEN_ITEST_HELIX',
        reason: 'x',
      },
    ],
    gatedFiles,
  )
  assert.equal(problems.length, 2)
})

test('a targeted package test run covers only the named file', () => {
  const run =
    'pnpm --filter @garden/agent-runtime test src/auth.integration.test.ts'
  assert.deepEqual(coveredTargets(run, packageDirs), [
    'packages/agent-runtime/src/auth.integration.test.ts',
  ])
  const problems = findUncoveredGates({
    gatedFiles: [gate('packages/agent-runtime/src/other.integration.test.ts')],
    steps: [{ env: { GARDEN_ITEST_HELIX: '1' }, run }],
    packageDirs,
    allowlist: [],
  })
  assert.equal(problems.length, 1)
})

test('reads unnamed steps', () => {
  const steps = parseWorkflowSteps(`
    steps:
      - uses: actions/checkout@v5
      - run: pnpm --filter @garden/web test
        env:
          GARDEN_ITEST_HELIX: '1'
`)
  assert.equal(steps.length, 2)
  assert.deepEqual(steps[1].env, { GARDEN_ITEST_HELIX: '1' })
  assert.deepEqual(coveredTargets(steps[1].run, packageDirs), ['apps/web/'])
})
