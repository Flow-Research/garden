import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { failAutomationRun } from './run-service'

const databaseRef = vi.hoisted(() => ({
  url: '',
  db: undefined as object | undefined,
}))

vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@garden/db/runtime')>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === databaseRef.url && databaseRef.db
        ? databaseRef.db
        : actual.getPooledDb(connectionString),
  }
})

describe('failAutomationRun (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    databaseRef.url = testDb.databaseUrl
    databaseRef.db = testDb.db
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function seedRun(status: 'running' | 'completed' = 'running') {
    const workspaceId = randomUUID()
    const userId = randomUUID()
    const agentId = randomUUID()
    const automationId = randomUUID()
    const runId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Crash close workspace',
      slug: `crash-close-${workspaceId}`,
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
      name: 'Crash close agent',
      hostName: agentId,
    })
    await testDb.db.insert(schema.automation).values({
      id: automationId,
      workspaceId,
      title: 'Crash close automation',
      createdBy: userId,
      assigneeAgentId: agentId,
      systemPrompt: 'Return a result.',
      executionConfig: {},
    })
    await testDb.db.insert(schema.automationRun).values({
      id: runId,
      workspaceId,
      automationId,
      agentId,
      hostName: agentId,
      source: 'manual',
      status,
      workflowInstanceId: runId,
      resultJson: {
        observability: {
          trace: [{ ts: '2026-01-01T00:00:00.000Z', kind: 'turn_started' }],
        },
      },
    })
    return { automationId, runId }
  }

  const env = () => ({ HYPERDRIVE: { connectionString: testDb.databaseUrl } })
  const failure = { cause: 'memory_limit' } as const

  async function readRun(runId: string) {
    const [run] = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.id, runId))
    return run
  }

  it('fails a running run, appends the terminal trace, and counts the failure', async () => {
    const seeded = await seedRun()
    const result = await failAutomationRun(env(), {
      runId: seeded.runId,
      failure,
    })

    expect(result.isOk()).toBe(true)
    if (result.isOk()) expect(result.value.closed).toBe(true)
    const run = await readRun(seeded.runId)
    expect(run).toMatchObject({
      status: 'failed',
      failureReason: 'memory_limit',
      error: 'memory_limit',
    })
    expect(run?.completedAt).toBeInstanceOf(Date)
    expect(run?.resultJson).toMatchObject({
      observability: {
        trace: [
          { kind: 'turn_started' },
          { kind: 'run_failed', error: 'memory_limit' },
        ],
      },
      resolution: 'failed',
      reason: 'memory_limit',
    })
    const [automation] = await testDb.db
      .select({
        runCount: schema.automation.runCount,
        failureCount: schema.automation.failureCount,
      })
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation).toMatchObject({ runCount: 1, failureCount: 1 })
  })

  it('does not count a run twice', async () => {
    const seeded = await seedRun()
    expect(
      (await failAutomationRun(env(), { runId: seeded.runId, failure })).isOk(),
    ).toBe(true)
    const second = await failAutomationRun(env(), {
      runId: seeded.runId,
      failure,
    })

    expect(second.isOk()).toBe(true)
    if (second.isOk()) expect(second.value.closed).toBe(false)
    const [automation] = await testDb.db
      .select({
        runCount: schema.automation.runCount,
        failureCount: schema.automation.failureCount,
      })
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation).toMatchObject({ runCount: 1, failureCount: 1 })
  })

  it('leaves a completed run unchanged', async () => {
    const seeded = await seedRun('completed')
    const before = await readRun(seeded.runId)
    const result = await failAutomationRun(env(), {
      runId: seeded.runId,
      failure,
    })

    expect(result.isOk()).toBe(true)
    if (result.isOk()) expect(result.value.closed).toBe(false)
    expect(await readRun(seeded.runId)).toEqual(before)
    const [automation] = await testDb.db
      .select({
        runCount: schema.automation.runCount,
        failureCount: schema.automation.failureCount,
      })
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation).toMatchObject({ runCount: 0, failureCount: 0 })
  })

  it('counts one failure when two calls race', async () => {
    const seeded = await seedRun()
    const results = await Promise.all([
      failAutomationRun(env(), { runId: seeded.runId, failure }),
      failAutomationRun(env(), { runId: seeded.runId, failure }),
    ])

    expect(
      results.filter((result) => result.isOk() && result.value.closed),
    ).toHaveLength(1)
    const [automation] = await testDb.db
      .select({
        runCount: schema.automation.runCount,
        failureCount: schema.automation.failureCount,
      })
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation).toMatchObject({ runCount: 1, failureCount: 1 })
  })
})
