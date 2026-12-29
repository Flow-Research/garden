import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { IssueRunStatus } from '../index.ts'
import { issueRunTaskExample } from '../examples/issue-run-task.ts'
import {
  createTrialIdentity,
  runIssueRunTask,
  type IssueRunRunnerConfig,
} from './issue-run.ts'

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
            agent_id: agentId,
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
 * request, then `afterCancel` when that is set. `agentIdAfterCancel` makes
 * reads after the cancel return a run from another agent.
 */
function stuckRunFetch(input: {
  runStatus: IssueRunStatus
  afterCancel?: IssueRunStatus
  failLaterCleanupRead?: boolean
  agentId?: string
  agentIdAfterCancel?: string
}): typeof fetch {
  const date = '2026-01-01T00:00:00.000Z'
  let cancelled = false
  let cleanupReads = 0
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
      return Response.json({ ok: true })
    }
    assert.equal(path, '/api/runs/' + runId)
    if (cancelled && input.failLaterCleanupRead && cleanupReads++ > 0)
      return new Response(null, { status: 502 })
    const status =
      cancelled && input.afterCancel ? input.afterCancel : input.runStatus
    return Response.json({
      run: {
        id: runId,
        issue_id: issueId,
        agent_id:
          (cancelled ? input.agentIdAfterCancel : undefined) ??
          input.agentId ??
          agentId,
        workspace_id: workspaceId,
        status,
        usage: null,
        started_at: date,
        finished_at:
          status === 'cancelled' || status === 'succeeded' ? date : null,
        created_at: date,
        updated_at: date,
      },
      events: [],
      work_products: [],
    })
  }
}

function runStuckTask(
  fetchOverride: typeof fetch,
  overrides: Partial<IssueRunRunnerConfig> = {},
) {
  return runIssueRunTask({
    task: issueRunTaskExample,
    identity: createTrialIdentity({
      taskId: issueRunTaskExample.taskId,
      taskVersion: issueRunTaskExample.version,
    }),
    config: {
      baseUrl: 'http://localhost:3000',
      workspaceId,
      agentId,
      deadlineMs: 300,
      pollIntervalMs: 100,
      sessionCookie: 'session=synthetic',
      fetch: fetchOverride,
      ...overrides,
    },
  })
}

/** Holds a request open until its deadline signal aborts it. */
function untilAborted(signal: AbortSignal | null | undefined) {
  return new Promise<never>((_, reject) => {
    // AbortSignal.timeout does not keep Node running; the held timer does.
    const hold = setTimeout(() => {}, 10_000)
    signal?.addEventListener('abort', () => {
      clearTimeout(hold)
      reject(signal.reason)
    })
  })
}

const otherAgentId = '00000000-0000-4000-8000-000000000009'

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

it('refuses a run that another agent executed', async () => {
  const result = await runStuckTask(
    stuckRunFetch({ runStatus: 'succeeded', agentId: otherAgentId }),
  )

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'identity_mismatch')
})

it('does not treat a transport timeout as the end of the trial', async () => {
  const respond = stuckRunFetch({
    runStatus: 'running',
    afterCancel: 'cancelled',
  })
  let reads = 0
  const result = await runStuckTask(
    async (url, init) => {
      if (new URL(String(url)).pathname === '/api/runs/' + runId) {
        reads += 1
        if (reads === 2)
          throw new DOMException('The transport timed out.', 'TimeoutError')
      }
      return respond(url, init)
    },
    { deadlineMs: 10_000 },
  )

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'network_error')
  assert.notEqual(result.error.cleanupUnconfirmed, true)
})

it('treats a reply cut off by the deadline as the deadline', async () => {
  const respond = stuckRunFetch({
    runStatus: 'waiting_for_approval',
    afterCancel: 'cancelled',
  })
  let reads = 0
  const result = await runStuckTask(async (url, init) => {
    if (new URL(String(url)).pathname !== '/api/runs/' + runId)
      return respond(url, init)
    reads += 1
    if (reads !== 2) return respond(url, init)
    // The headers arrive, then the body stops halfway until the deadline.
    return new Response(
      new ReadableStream({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode('{"run":'))
          untilAborted(init?.signal).catch((reason) => controller.error(reason))
        },
      }),
    )
  })

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'deadline_reached')
  assert.equal(result.error.runStatus, 'waiting_for_approval')
  assert.notEqual(result.error.cleanupUnconfirmed, true)
})

it('reports an identity mismatch seen while stopping the run', async () => {
  const result = await runStuckTask(
    stuckRunFetch({ runStatus: 'running', agentIdAfterCancel: otherAgentId }),
  )

  assert.ok(result.isErr())
  assert.equal(result.error.code, 'identity_mismatch')
  assert.equal(result.error.cleanupUnconfirmed, true)
  assert.equal(result.error.runStatus, 'running')
})

it('keeps the last verified cleanup status when a later read fails', async () => {
  const result = await runStuckTask(
    stuckRunFetch({
      runStatus: 'running',
      afterCancel: 'waiting_for_input',
      failLaterCleanupRead: true,
    }),
  )
  assert.ok(result.isErr())
  assert.equal(result.error.cleanupUnconfirmed, true)
  assert.equal(result.error.runStatus, 'waiting_for_input')
  assert.match(
    result.error.message,
    /last status after cancel was waiting_for_input/,
  )
})
