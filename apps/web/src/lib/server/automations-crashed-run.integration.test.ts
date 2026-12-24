import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import type { AppEnv } from './env'
import { dispatchAutomation } from './automations'
import { failAutomationRun } from '@garden/server/automations/run-service'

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

describe('dispatchAutomation after a crashed run', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    databaseRef.url = testDb.databaseUrl
    databaseRef.db = testDb.db
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('does not skip the next dispatch after the active run is failed', async () => {
    const workspaceId = randomUUID()
    const userId = randomUUID()
    const agentId = randomUUID()
    const automationId = randomUUID()
    const runningRunId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Crashed dispatch workspace',
      slug: `crashed-dispatch-${workspaceId}`,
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
      name: 'Dispatch agent',
      hostName: agentId,
    })
    await testDb.db.insert(schema.automation).values({
      id: automationId,
      workspaceId,
      title: 'Skip while active',
      createdBy: userId,
      assigneeAgentId: agentId,
      status: 'active',
      concurrencyPolicy: 'skip',
      systemPrompt: 'Return a result.',
      executionConfig: {},
    })
    await testDb.db.insert(schema.automationRun).values({
      id: runningRunId,
      workspaceId,
      automationId,
      agentId,
      hostName: agentId,
      source: 'manual',
      status: 'running',
      workflowInstanceId: runningRunId,
    })
    const startAutomationRunWorkflow = vi.fn(async () => undefined)
    const env = Object.assign({} as AppEnv, {
      HYPERDRIVE: { connectionString: testDb.databaseUrl },
      AgentDO: {
        idFromName: (name: string) => ({ toString: () => name }),
        get: () => ({ startAutomationRunWorkflow }),
      },
    })
    const [automation] = await testDb.db
      .select()
      .from(schema.automation)
      .where(eq(schema.automation.id, automationId))
    if (!automation) throw new Error('Seeded automation was not found')

    const skipped = await dispatchAutomation({
      env,
      automation,
      source: 'manual',
      actorId: userId,
    })
    expect(skipped.isOk()).toBe(true)
    expect(skipped.isOk() && skipped.value.status).toBe('skipped')

    const failed = await failAutomationRun(env, {
      runId: runningRunId,
      failure: { cause: 'unknown' },
    })
    expect(failed.isOk()).toBe(true)

    const next = await dispatchAutomation({
      env,
      automation,
      source: 'manual',
      actorId: userId,
    })
    expect(next.isOk()).toBe(true)
    expect(next.isOk() && next.value.status).not.toBe('skipped')
    expect(startAutomationRunWorkflow).toHaveBeenCalledTimes(1)
  })
})
