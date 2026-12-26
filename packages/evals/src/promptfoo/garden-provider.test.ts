import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { uploadedBriefTask } from '../examples/chat-tasks.ts'
import { issueRunTaskExample } from '../examples/issue-run-task.ts'
import GardenProvider from './garden-provider.ts'

/** Returns the time limit of one trial that stops at Garden's first reply. */
async function trialDeadlineMs(
  t: TestContext,
  taskId: string,
  suiteLimitMs: number,
) {
  const dir = await mkdtemp(join(tmpdir(), 'garden-nightly-provider-'))
  const env = {
    EVAL_NIGHTLY_RUN_DIRECTORY: dir,
    GARDEN_EVAL_SESSION_COOKIE: 'session=synthetic',
    GARDEN_EVAL_BASE_URL: 'http://localhost:3000',
    GARDEN_EVAL_DEADLINE_MS: String(suiteLimitMs),
    GARDEN_EVAL_POLL_INTERVAL_MS: '100',
    EVAL_RESET_DEADLINE_MS: '250',
    EVAL_SIGN_IN_DEADLINE_MS: '100',
    EVAL_SIGN_OUT_DEADLINE_MS: '100',
  }
  const saved = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  )
  Object.assign(process.env, env)
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  })
  t.mock.method(globalThis, 'fetch', async () => Response.json([]))
  const result = await new GardenProvider().callApi('', {
    vars: {
      taskId,
      agentId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      resetStartedAt: '2026-01-01T00:00:00.000Z',
      resetMs: 1,
      repeat: 1,
    },
  })
  const report = result.metadata.garden
  assert.ok('configuration' in report, 'the trial reached its runner')
  return report.configuration.deadlineMs
}

it('uses the time limit of the task', async (t) => {
  assert.ok(uploadedBriefTask.deadlineMs)
  assert.equal(
    await trialDeadlineMs(t, uploadedBriefTask.taskId, 240_000),
    uploadedBriefTask.deadlineMs,
  )
})

it('uses the suite limit when the task has no limit of its own', async (t) => {
  assert.equal(
    await trialDeadlineMs(t, issueRunTaskExample.taskId, 240_000),
    240_000,
  )
})

it('never gives a task more time than the suite allows', async (t) => {
  assert.equal(await trialDeadlineMs(t, uploadedBriefTask.taskId, 5_000), 5_000)
})

it('reports when a run it gave up on may still be live', async (t) => {
  const workspaceId = '00000000-0000-4000-8000-000000000001'
  const agentId = '00000000-0000-4000-8000-000000000002'
  const issueId = '00000000-0000-4000-8000-000000000003'
  const runId = '00000000-0000-4000-8000-000000000004'
  const date = '2026-01-01T00:00:00.000Z'
  const dir = await mkdtemp(join(tmpdir(), 'garden-provider-'))
  const env = {
    EVAL_NIGHTLY_RUN_DIRECTORY: dir,
    GARDEN_EVAL_BASE_URL: 'http://localhost:3000',
    GARDEN_EVAL_SESSION_COOKIE: 'session=synthetic',
    GARDEN_EVAL_DEADLINE_MS: '300',
    GARDEN_EVAL_POLL_INTERVAL_MS: '100',
    EVAL_RESET_DEADLINE_MS: '250',
    EVAL_SIGN_IN_DEADLINE_MS: '100',
    EVAL_SIGN_OUT_DEADLINE_MS: '100',
  }
  const saved = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  )
  Object.assign(process.env, env)
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  })
  // The run never leaves `running`, so the cancel is never confirmed.
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname
    if (path === '/api/workspaces')
      return Response.json([{ id: workspaceId, slug: 'garden-eval-fixture' }])
    if (path === '/api/agents')
      return Response.json([
        {
          id: agentId,
          workspace_id: workspaceId,
          name: 'Garden Eval Agent',
          record_status: 'active',
        },
      ])
    if (path === '/api/issues')
      return Response.json({
        id: issueId,
        workspace_id: workspaceId,
        assignee_id: agentId,
        assignee_type: 'agent',
      })
    if (path === '/api/issues/' + issueId + '/runs')
      return Response.json({ kind: 'started', runId })
    if (path === '/api/issues/' + issueId + '/cancel')
      return Response.json({ ok: true })
    assert.equal(path, '/api/runs/' + runId)
    return Response.json({
      run: {
        id: runId,
        issue_id: issueId,
        agent_id: agentId,
        workspace_id: workspaceId,
        status: 'running',
        usage: null,
        started_at: date,
        finished_at: null,
        created_at: date,
        updated_at: date,
      },
      events: [],
      work_products: [],
    })
  })

  const result = await new GardenProvider().callApi('', {
    vars: {
      taskId: issueRunTaskExample.taskId,
      repeat: 1,
      workspaceId,
      agentId,
      resetStartedAt: date,
      resetMs: 1,
    },
  })

  assert.partialDeepStrictEqual(result.metadata.garden, {
    cleanupUnconfirmed: true,
  })
  assert.equal(existsSync(join(dir, 'reset-poisoned')), true)
})
