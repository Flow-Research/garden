import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { crashedIssueRunTask } from '../examples/issue-run-task.ts'
import GardenProvider from './garden-provider.ts'

const workspaceId = '00000000-0000-4000-8000-000000000001'
const agentId = '00000000-0000-4000-8000-000000000002'
const issueId = '00000000-0000-4000-8000-000000000003'
const runId = '00000000-0000-4000-8000-000000000004'
const date = '2026-01-01T00:00:00.000Z'

it('reports a stuck crashed run as failed and stops later trials if it may still be live', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'garden-provider-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    EVAL_NIGHTLY_RUN_DIRECTORY: dir,
    GARDEN_EVAL_BASE_URL: 'http://localhost:3000',
    GARDEN_EVAL_SESSION_COOKIE: 'session=synthetic',
    GARDEN_EVAL_DEADLINE_MS: '2000',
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

  let cancelled = false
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
    if (path === '/api/issues/' + issueId + '/cancel') {
      cancelled = true
      return Response.json({ ok: true })
    }
    assert.equal(path, '/api/runs/' + runId)
    if (cancelled) return new Response(null, { status: 502 })
    return Response.json({
      run: {
        id: runId,
        issue_id: issueId,
        agent_id: agentId,
        workspace_id: workspaceId,
        status: 'queued',
        usage: null,
        started_at: null,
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
      taskId: crashedIssueRunTask.taskId,
      repeat: 1,
      workspaceId,
      agentId,
      resetStartedAt: date,
      resetMs: 1,
    },
  })

  assert.equal(result.metadata.garden.outcome, 'failed')
  assert.partialDeepStrictEqual(result.metadata.garden, {
    cleanupUnconfirmed: true,
  })
  assert.equal(existsSync(join(dir, 'reset-poisoned')), true)
  assert.equal(existsSync(join(dir, 'provider-active')), false)
})
