import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { getPooledDb as GetPooledDb } from '@garden/db/runtime'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import {
  startAutomationRun,
  type AutomationRunEnv,
  type StartAutomationRunInput,
} from './run-service'

const testDbRef = vi.hoisted(() => ({ url: '', db: undefined as unknown }))

vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<{ getPooledDb: typeof GetPooledDb }>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === testDbRef.url && testDbRef.db
        ? (testDbRef.db as ReturnType<typeof GetPooledDb>)
        : actual.getPooledDb(connectionString),
  }
})

describe('startAutomationRun concurrency (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    testDbRef.url = testDb.databaseUrl
    testDbRef.db = testDb.db
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function seedAutomation(concurrencyPolicy: 'skip' | 'replace') {
    const workspaceId = randomUUID()
    const userId = randomUUID()
    const agentId = randomUUID()
    const automationId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Automation workspace',
      slug: `automation-${workspaceId}`,
    })
    await testDb.db
      .insert(schema.user)
      .values({ id: userId, email: `${userId}@example.com`, name: 'Owner' })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: userId,
      name: 'Automation agent',
      hostName: agentId,
    })
    await testDb.db.insert(schema.automation).values({
      id: automationId,
      workspaceId,
      title: 'Concurrent automation',
      assigneeAgentId: agentId,
      createdBy: userId,
      concurrencyPolicy,
      status: 'active',
    })
    return { workspaceId, userId, agentId, automationId }
  }

  function envWith(input: {
    started: string[]
    cancelledWorkflows?: string[]
    abortedRuns?: string[]
  }): AutomationRunEnv {
    const agentDO: NonNullable<AutomationRunEnv['AgentDO']> = {
      idFromName: (name: string) => ({ toString: () => name }),
      get: () => ({
        startAutomationRunWorkflow: async ({ runId }: { runId: string }) => {
          input.started.push(runId)
        },
        cancelAutomationRun: async ({ runId }: { runId: string }) => {
          input.abortedRuns?.push(runId)
        },
      }),
    }
    return {
      HYPERDRIVE: { connectionString: testDb.databaseUrl },
      RUN_WORKFLOW: {
        get: async (id: string) => ({
          sendEvent: async () => {
            input.cancelledWorkflows?.push(id)
          },
          status: async () => ({ status: 'running' }),
        }),
      },
      AgentDO: agentDO,
    }
  }

  function inputFor(
    seeded: Awaited<ReturnType<typeof seedAutomation>>,
    source: StartAutomationRunInput['source'] = 'manual',
  ): StartAutomationRunInput {
    return {
      workspaceId: seeded.workspaceId,
      automationId: seeded.automationId,
      source,
      agentId: seeded.agentId,
      actor: { type: 'member', id: seeded.userId },
    }
  }

  it('starts one run and records the other as skipped under concurrent skip dispatches', async () => {
    const seeded = await seedAutomation('skip')
    const started: string[] = []
    const env = envWith({ started })
    const input = inputFor(seeded)

    const outcomes = await Promise.all([
      startAutomationRun(env, input),
      startAutomationRun(env, input),
    ])

    const values = outcomes.map((outcome) => outcome.unwrap())
    const types = values.map((value) => value.kind).sort()
    expect(types).toEqual(['skipped', 'started'])
    expect(started).toHaveLength(1)

    const runs = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.automationId, seeded.automationId))
    expect(runs).toHaveLength(2)
    expect(runs.filter((run) => run.status === 'queued')).toHaveLength(1)
    expect(runs.filter((run) => run.status === 'skipped')).toHaveLength(1)
    const skipped = runs.find((run) => run.status === 'skipped')
    expect(skipped?.failureReason).toBe('concurrency_policy_skip')
    expect(started).toEqual(
      runs.filter((run) => run.status === 'queued').map((run) => run.id),
    )

    const [automation] = await testDb.db
      .select()
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation?.runCount).toBe(1)
    expect(automation?.skipCount).toBe(1)
    expect(automation?.lastRunAt).not.toBeNull()
  })

  it('serializes a scheduled fire racing a manual trigger under skip', async () => {
    const seeded = await seedAutomation('skip')
    const started: string[] = []
    const env = envWith({ started })

    const outcomes = await Promise.all([
      startAutomationRun(env, inputFor(seeded, 'manual')),
      startAutomationRun(env, inputFor(seeded, 'schedule')),
    ])

    expect(outcomes.map((outcome) => outcome.unwrap().kind).sort()).toEqual([
      'skipped',
      'started',
    ])
    expect(started).toHaveLength(1)
    const live = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.automationId, seeded.automationId))
    expect(live.filter((run) => run.status === 'queued')).toHaveLength(1)
  })

  it('cancels the active run and starts only the replacement under replace', async () => {
    const seeded = await seedAutomation('replace')
    const started: string[] = []
    const cancelledWorkflows: string[] = []
    const env = envWith({ started, cancelledWorkflows })
    const input = inputFor(seeded)

    const outcomes = await Promise.all([
      startAutomationRun(env, input),
      startAutomationRun(env, input),
    ])

    expect(outcomes.map((outcome) => outcome.unwrap().kind)).toEqual([
      'started',
      'started',
    ])
    expect(started).toHaveLength(2)

    const runs = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.automationId, seeded.automationId))
    expect(runs).toHaveLength(2)
    const live = runs.filter((run) => run.status === 'queued')
    const cancelled = runs.filter((run) => run.status === 'cancelled')
    expect(live).toHaveLength(1)
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0]?.failureReason).toBe('replaced_by_automation')
    expect(cancelledWorkflows).toEqual(
      cancelled.map((run) => run.workflowInstanceId ?? run.id),
    )
    expect(started).toContain(live[0]?.id)

    const [automation] = await testDb.db
      .select()
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation?.runCount).toBe(2)
    expect(automation?.skipCount).toBe(0)
  })
})
