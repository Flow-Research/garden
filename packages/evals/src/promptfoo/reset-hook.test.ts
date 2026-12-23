import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import {
  crashedIssueRunTask,
  issueRunTaskExample,
} from '../examples/issue-run-task.ts'
import { beforeEach, resetCommand } from './reset-hook.ts'

it('asks the reset for a seed only when the task names one', () => {
  const trial = { runKey: 'synthetic-1', repeat: 1 }
  assert.deepEqual(
    resetCommand({ ...trial, task: crashedIssueRunTask }).slice(-4),
    ['--repeat', '1', '--seed', 'agent_without_permissions'],
  )
  assert.equal(
    resetCommand({ ...trial, task: issueRunTaskExample }).includes('--seed'),
    false,
  )
})

it('poisons the rest of the run if an earlier provider is still active', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'garden-nightly-hook-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    EVAL_NIGHTLY_RUN_DIRECTORY: dir,
    EVAL_NIGHTLY_RUN_KEY: 'synthetic-1',
    PROMPTFOO_EVAL_TIMEOUT_MS: '301000',
    GARDEN_EVAL_DEADLINE_MS: '1000',
    GARDEN_EVAL_POLL_INTERVAL_MS: '100',
    EVAL_RESET_DEADLINE_MS: '250',
    EVAL_SIGN_IN_DEADLINE_MS: '100',
    EVAL_SIGN_OUT_DEADLINE_MS: '100',
  }
  const saved = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  )
  Object.assign(process.env, env)
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const test = { vars: { taskId: 'answers.uploaded-brief-facts' } }
  const active = join(dir, 'provider-active')
  await writeFile(active, 'previous trial')
  const first = await beforeEach({ test })
  assert.ok('resetError' in first.test.vars)
  assert.match(await readFile(join(dir, 'reset-poisoned'), 'utf8'), /cleanup/i)
  await unlink(active)
  const second = await beforeEach({ test })
  assert.ok('resetError' in second.test.vars)
  await assert.rejects(readFile(join(dir, 'reset-active')), { code: 'ENOENT' })
})
