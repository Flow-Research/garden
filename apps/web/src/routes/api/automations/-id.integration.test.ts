import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { automationDetailResponseSchema } from '@/lib/api/automations-contract'
import { Route } from './$id'

const refs = vi.hoisted(() => ({
  url: '',
  db: undefined as object | undefined,
  env: { HYPERDRIVE: { connectionString: '' } },
  requireWorkspaceAccess: vi.fn(),
}))

vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@garden/db/runtime')>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === refs.url && refs.db
        ? refs.db
        : actual.getPooledDb(connectionString),
  }
})
vi.mock('@/lib/server/env', () => ({ appEnv: refs.env }))
vi.mock('@/lib/server/control-plane', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceAccess: refs.requireWorkspaceAccess,
}))

function get(id: string) {
  const handlers = Route.options.server?.handlers
  if (!handlers || typeof handlers === 'function')
    throw new Error('Expected workflow handlers')
  const handle = handlers.GET as (input: {
    params: { id: string }
    request: Request
  }) => Promise<Response>
  return handle({
    params: { id },
    request: new Request(`https://garden.test/api/automations/${id}`),
  })
}

describe('GET /api/automations/$id against Postgres', () => {
  let testDb: TestDb
  const automationId = randomUUID()

  beforeAll(async () => {
    testDb = await startTestDb()
    refs.url = testDb.databaseUrl
    refs.db = testDb.db
    refs.env.HYPERDRIVE.connectionString = testDb.databaseUrl

    const workspaceId = randomUUID()
    const userId = randomUUID()
    const agentId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Detail workspace',
      slug: `detail-${workspaceId}`,
    })
    await testDb.db.insert(schema.user).values({
      id: userId,
      email: `${userId}@example.com`,
      name: 'Owner',
    })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: userId,
      name: 'Reporter',
      hostName: agentId,
    })
    await testDb.db.insert(schema.automation).values({
      id: automationId,
      workspaceId,
      title: 'Daily status',
      createdBy: userId,
      assigneeAgentId: agentId,
      status: 'active',
      executionConfig: {},
    })
    await testDb.db.insert(schema.automationTrigger).values({
      id: randomUUID(),
      automationId,
      kind: 'schedule',
      cronExpression: '0 9 * * *',
      timezone: 'Africa/Lagos',
    })
    const run = {
      workspaceId,
      automationId,
      agentId,
      hostName: agentId,
      source: 'schedule',
    }
    await testDb.db.insert(schema.automationRun).values([
      {
        ...run,
        id: randomUUID(),
        status: 'completed',
        triggeredAt: new Date('2026-12-25T08:00:00Z'),
        usageJson: {
          input_tokens: 9000,
          output_tokens: 3400,
          cached_input_tokens: 4000,
          total_tokens: 12400,
          model: 'test-model',
          model_provider: 'test',
          step_count: 6,
          recorded_at_ms: 0,
        },
      },
      {
        ...run,
        id: randomUUID(),
        status: 'failed',
        triggeredAt: new Date('2026-12-24T08:00:00Z'),
        failureReason: 'no_output',
        usageJson: null,
      },
    ])
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('returns a detail response that matches the contract, with run usage and the budget', async () => {
    refs.requireWorkspaceAccess.mockResolvedValue({})
    const response = await get(automationId)
    expect(response.status).toBe(200)

    const body = automationDetailResponseSchema.parse(
      ((await response.json()) as { value: unknown }).value,
    )
    expect(body.run_token_budget).toBeGreaterThan(0)
    expect(body.triggers).toHaveLength(1)
    expect(
      body.runs.map((run) => [run.status, run.total_tokens, run.step_count]),
    ).toEqual([
      ['completed', 12400, 6],
      ['failed', null, null],
    ])
    expect(body.runs[1]?.failure).toEqual({ cause: 'no_output' })
  })

  it('returns the access check response when the caller cannot see the workspace', async () => {
    refs.requireWorkspaceAccess.mockResolvedValue(
      Response.json({ error: 'Forbidden' }, { status: 403 }),
    )
    expect((await get(automationId)).status).toBe(403)
  })

  it('returns 404 for a workflow that does not exist', async () => {
    expect((await get(randomUUID())).status).toBe(404)
  })
})
