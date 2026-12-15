import assert from 'node:assert/strict'
import { it } from 'node:test'
import { issueRunTaskExample } from '../examples/issue-run-task.ts'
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
