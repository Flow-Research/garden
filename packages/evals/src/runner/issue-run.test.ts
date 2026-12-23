import assert from 'node:assert/strict'
import { it } from 'node:test'
import {
  crashedIssueRunTask,
  issueRunTaskExample,
} from '../examples/issue-run-task.ts'
import type { IssueRunStatus } from '../index.ts'
import { createTrialIdentity, runIssueRunTask } from './issue-run.ts'

const workspaceId = '00000000-0000-4000-8000-000000000001'
const agentId = '00000000-0000-4000-8000-000000000002'
const issueId = '00000000-0000-4000-8000-000000000003'
const runId = '00000000-0000-4000-8000-000000000004'

it('checks terminal status after a failed cancel lookup and polls again if still running', async () => {
  const paths: string[] = []
  let reads = 0
  const date = '2026-01-01T00:00:00.000Z'
  const result = await runIssueRunTask({
    task: issueRunTaskExample,
    identity: createTrialIdentity({
      taskId: issueRunTaskExample.taskId,
      taskVersion: issueRunTaskExample.version,
    }),
    config: {
      baseUrl: 'http://localhost:3000',
      workspaceId,
      agentId,
      deadlineMs: 2000,
      pollIntervalMs: 400,
      sessionCookie: 'session=synthetic',
      fetch: async (url) => {
        const path = new URL(String(url)).pathname
        paths.push(path)
        if (path === '/api/workspaces')
          return Response.json([
            { id: workspaceId, slug: 'garden-eval-fixture' },
          ])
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
          return new Response(null, { status: 404 })
        assert.equal(path, '/api/runs/' + runId)
        reads += 1
        if (reads === 1) return new Response(null, { status: 502 })
        return Response.json({
          run: {
            id: runId,
            issue_id: issueId,
            workspace_id: workspaceId,
            status: reads === 2 ? 'running' : 'succeeded',
            usage: null,
            started_at: date,
            finished_at: reads === 2 ? null : date,
            created_at: date,
            updated_at: date,
          },
          events: [],
          work_products: [],
        })
      },
    },
  })

  assert.ok(
    result.isErr(),
    'the original observation failed, so it stays invalid',
  )
  assert.notEqual(result.error.cleanupUnconfirmed, true)
  assert.deepEqual(paths.slice(-3), [
    '/api/issues/' + issueId + '/cancel',
    '/api/runs/' + runId,
    '/api/runs/' + runId,
  ])
})

/**
 * Builds a fake Garden API whose run reports `runStatus` until the cancel
 * request, then `afterCancel` when that is set.
 */
function stuckRunFetch(input: {
  runStatus: IssueRunStatus
  afterCancel?: 'cancelled'
  startedAt?: null
  onCancel?: () => void
}): typeof fetch {
  const date = '2026-01-01T00:00:00.000Z'
  let cancelled = false
  return async (url) => {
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
      input.onCancel?.()
      return Response.json({ ok: true })
    }
    assert.equal(path, '/api/runs/' + runId)
    const status =
      cancelled && input.afterCancel ? input.afterCancel : input.runStatus
    return Response.json({
      run: {
        id: runId,
        issue_id: issueId,
        workspace_id: workspaceId,
        status,
        usage: null,
        started_at: input.startedAt === null ? null : date,
        finished_at: status === 'cancelled' ? date : null,
        created_at: date,
        updated_at: date,
      },
      events: [],
      work_products: [],
    })
  }
}

function runStuckTask(fetchOverride: typeof fetch, task = issueRunTaskExample) {
  return runIssueRunTask({
    task,
    identity: createTrialIdentity({
      taskId: task.taskId,
      taskVersion: task.version,
    }),
    config: {
      baseUrl: 'http://localhost:3000',
      workspaceId,
      agentId,
      deadlineMs: 1000,
      pollIntervalMs: 100,
      cleanupMs: 200,
      sessionCookie: 'session=synthetic',
      fetch: fetchOverride,
    },
  })
}

it('names the last run status when the deadline passes and cancel stops the run', async () => {
  const result = await runStuckTask(
    stuckRunFetch({
      runStatus: 'waiting_for_approval',
      afterCancel: 'cancelled',
    }),
  )

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'deadline_reached')
  assert.equal(result.error.runStatus, 'waiting_for_approval')
  assert.equal(result.error.runId, runId)
  assert.notEqual(result.error.cleanupUnconfirmed, true)
  assert.match(result.error.message, /last status was waiting_for_approval\./)
})

it('names the status after cancel when Garden does not confirm the run stopped', async () => {
  const result = await runStuckTask(stuckRunFetch({ runStatus: 'running' }))

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'deadline_reached')
  assert.equal(result.error.runStatus, 'running')
  assert.equal(result.error.cleanupUnconfirmed, true)
  assert.match(result.error.message, /last status was running\./)
  assert.match(result.error.message, /last status after cancel was running\./)
  assert.ok(
    result.error.message.length <= 300,
    'the trial report caps diagnostic messages at 300 characters',
  )
})

it('keeps the last verified status when a later poll is still in flight at the deadline', async () => {
  const respond = stuckRunFetch({ runStatus: 'waiting_for_approval' })
  let reads = 0
  const result = await runStuckTask(async (url, init) => {
    if (new URL(String(url)).pathname !== '/api/runs/' + runId)
      return respond(url, init)
    reads += 1
    if (reads === 1) return respond(url, init)
    // Later polls never answer, so the request's deadline signal ends them.
    // AbortSignal.timeout does not keep Node running; the held timer does.
    return new Promise<Response>((_, reject) => {
      const hold = setTimeout(() => {}, 10_000)
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(hold)
        reject(init.signal?.reason)
      })
    })
  })

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'deadline_reached')
  assert.equal(result.error.runStatus, 'waiting_for_approval')
  assert.equal(result.error.cleanupUnconfirmed, true)
  assert.match(result.error.message, /last status was waiting_for_approval\./)
})

it('fails the crash task when the run stays queued, and still stops the run', async () => {
  let cancels = 0
  const result = await runStuckTask(
    stuckRunFetch({
      runStatus: 'queued',
      startedAt: null,
      afterCancel: 'cancelled',
      onCancel: () => {
        cancels += 1
      },
    }),
    crashedIssueRunTask,
  )

  assert.ok(result.isOk())
  assert.equal(result.value.report.outcome, 'failed')
  assert.equal(result.value.cleanupUnconfirmed, false)
  assert.equal(cancels, 1)
  // The verdict uses the status from before the cancel, not the cancel's own.
  assert.ok(
    result.value.report.evidence && 'run' in result.value.report.evidence,
  )
  assert.equal(result.value.report.evidence.run?.status, 'queued')
})

it('keeps the failed verdict and reports the live run when the cancel is not confirmed', async () => {
  const result = await runStuckTask(
    stuckRunFetch({ runStatus: 'queued', startedAt: null }),
    crashedIssueRunTask,
  )

  assert.ok(result.isOk())
  assert.equal(result.value.report.outcome, 'failed')
  assert.equal(result.value.cleanupUnconfirmed, true)
})

it('passes the crash task when Garden marks the run failed, without a cancel', async () => {
  const result = await runStuckTask(
    stuckRunFetch({
      runStatus: 'failed',
      startedAt: null,
      onCancel: () => assert.fail('a finished run needs no cancel'),
    }),
    crashedIssueRunTask,
  )

  assert.ok(result.isOk())
  assert.equal(result.value.report.outcome, 'passed')
  assert.equal(result.value.cleanupUnconfirmed, false)
})

it('keeps the crash task invalid when the run started and is still live', async () => {
  const result = await runStuckTask(
    stuckRunFetch({ runStatus: 'running', afterCancel: 'cancelled' }),
    crashedIssueRunTask,
  )

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'deadline_reached')
})

it('keeps the status task invalid when its run stays queued', async () => {
  const result = await runStuckTask(
    stuckRunFetch({
      runStatus: 'queued',
      startedAt: null,
      afterCancel: 'cancelled',
    }),
  )

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'deadline_reached')
})

it('keeps the crash task invalid when the run status cannot be read', async () => {
  const respond = stuckRunFetch({ runStatus: 'queued', startedAt: null })
  const result = await runStuckTask(
    async (url, init) =>
      new URL(String(url)).pathname === '/api/runs/' + runId
        ? new Response(null, { status: 502 })
        : respond(url, init),
    crashedIssueRunTask,
  )

  assert.ok(result.isErr())
  assert.equal(result.error.cleanupUnconfirmed, true)
})
