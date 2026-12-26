import assert from 'node:assert/strict'
import { it } from 'node:test'
import { evalConfigurationSchema } from '../index.ts'
import { createGardenApiClient } from '../runner/garden-api.ts'

const workspaceId = '00000000-0000-4000-8000-000000000001'
const agentId = '00000000-0000-4000-8000-000000000002'

it('limits authenticated eval targets to local or Garden eval origins', () => {
  for (const baseUrl of [
    'http://localhost:3000/',
    'https://garden-eval.flow-research.workers.dev/',
  ]) {
    assert.equal(
      evalConfigurationSchema.safeParse({
        baseUrl,
        workspaceId,
        agentId,
        deadlineMs: 1000,
        pollIntervalMs: 100,
      }).success,
      true,
    )
  }
  for (const baseUrl of [
    'https://garden-eval.flow-research.workers.dev.evil.test/',
    'https://garden-eval.flow-research.workers.dev/path',
    'https://garden-dev.flow-research.workers.dev/',
    'http://garden-eval.flow-research.workers.dev/',
    'http://localhost.evil.test/',
  ]) {
    assert.equal(
      evalConfigurationSchema.safeParse({
        baseUrl,
        workspaceId,
        agentId,
        deadlineMs: 1000,
        pollIntervalMs: 100,
      }).success,
      false,
    )
  }
})

it('rejects a non-eval workspace before a write', async () => {
  const requests: string[] = []
  const client = createGardenApiClient({
    baseUrl: 'http://localhost:3000/',
    sessionCookie: 'session=secret',
    fetch: async (url) => {
      requests.push(String(url))
      return Response.json([{ id: workspaceId, slug: 'personal-workspace' }])
    },
  })
  const result = await client.verifyEvalTarget({
    workspaceId,
    agentId,
    deadlineAt: Date.now() + 1000,
  })
  assert.equal(result.isErr(), true)
  assert.deepEqual(requests, ['http://localhost:3000/api/workspaces'])
})

it('accepts a marked workspace and its active eval agent', async () => {
  const requests: string[] = []
  const client = createGardenApiClient({
    baseUrl: 'http://localhost:3000/',
    sessionCookie: 'session=secret',
    fetch: async (url) => {
      requests.push(String(url))
      return Response.json(
        String(url).includes('/api/agents')
          ? [
              {
                id: agentId,
                workspace_id: workspaceId,
                name: 'Garden Eval Agent',
                record_status: 'active',
              },
            ]
          : [{ id: workspaceId, slug: 'garden-eval-local' }],
      )
    },
  })
  const result = await client.verifyEvalTarget({
    workspaceId,
    agentId,
    deadlineAt: Date.now() + 1000,
  })
  assert.equal(result.isOk(), true)
  assert.deepEqual(requests, [
    'http://localhost:3000/api/workspaces',
    `http://localhost:3000/api/agents?workspace_id=${workspaceId}`,
  ])
})

it('records unreadable and server-error start replies as unconfirmed cleanup', async () => {
  for (const response of [
    new Response('{"kind":', { status: 202 }),
    new Response(null, { status: 502 }),
  ]) {
    const client = createGardenApiClient({
      baseUrl: 'http://localhost:3000',
      sessionCookie: 'session=synthetic',
      fetch: async () => response,
    })
    const result = await client.startIssueRun({
      issueId: workspaceId,
      deadlineAt: Date.now() + 1000,
    })
    assert.ok(result.isErr())
    assert.equal(result.error.cleanupUnconfirmed, true)
  }
})

it('does not indicate uncertain cleanup when the start deadline already expired', async () => {
  let requests = 0
  const client = createGardenApiClient({
    baseUrl: 'http://localhost:3000',
    sessionCookie: 'session=synthetic',
    fetch: async () => {
      requests += 1
      return new Response(null, { status: 500 })
    },
  })
  const result = await client.startIssueRun({
    issueId: workspaceId,
    deadlineAt: Date.now() - 1,
  })
  assert.ok(result.isErr())
  assert.equal(requests, 0)
  assert.equal(result.error.cleanupUnconfirmed, undefined)
})
