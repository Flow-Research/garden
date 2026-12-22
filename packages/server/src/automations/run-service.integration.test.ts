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

  async function seedActiveRun(
    seeded: Awaited<ReturnType<typeof seedAutomation>>,
    status: 'queued' | 'running',
  ) {
    const runId = randomUUID()
    await testDb.db.insert(schema.automationRun).values({
      id: runId,
      workspaceId: seeded.workspaceId,
      automationId: seeded.automationId,
      source: 'manual',
      status,
      agentId: seeded.agentId,
      hostName: seeded.agentId,
      workflowInstanceId: runId,
      triggeredAt: new Date(),
      updatedAt: new Date(),
    })
    return runId
  }

  async function waitUntil(condition: () => boolean) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (condition()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('Timed out waiting for condition')
  }

  function envWith(input: {
    started: string[]
    cancelledWorkflows?: string[]
    abortedRuns?: string[]
    onAbort?: (runId: string) => Promise<void>
  }): AutomationRunEnv {
    const agentDO: NonNullable<AutomationRunEnv['AgentDO']> = {
      idFromName: (name: string) => ({ toString: () => name }),
      get: () => ({
        startAutomationRunWorkflow: async ({ runId }: { runId: string }) => {
          input.started.push(runId)
        },
        cancelAutomationRun: async ({ runId }: { runId: string }) => {
          input.abortedRuns?.push(runId)
          await input.onAbort?.(runId)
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
    const abortedRuns: string[] = []
    const env = envWith({ started, cancelledWorkflows, abortedRuns })
    const input = inputFor(seeded)

    const first = (await startAutomationRun(env, input)).unwrap()
    expect(first.kind).toBe('started')
    const second = (await startAutomationRun(env, input)).unwrap()
    expect(second.kind).toBe('started')

    expect(started).toEqual([first.runId, second.runId])
    expect(cancelledWorkflows).toEqual([first.runId])
    expect(abortedRuns).toEqual([])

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
    expect(started).toContain(live[0]?.id)

    const [automation] = await testDb.db
      .select()
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation?.runCount).toBe(1)
    expect(automation?.skipCount).toBe(0)
  })

  it('aborts a replaced running run and counts it once', async () => {
    const seeded = await seedAutomation('replace')
    const oldRunId = await seedActiveRun(seeded, 'running')
    const started: string[] = []
    const cancelledWorkflows: string[] = []
    const abortedRuns: string[] = []
    const env = envWith({ started, cancelledWorkflows, abortedRuns })
    const input = { ...inputFor(seeded), runId: randomUUID() }

    const outcome = (await startAutomationRun(env, input)).unwrap()
    expect(outcome.kind).toBe('started')
    expect(outcome.runId).toBe(input.runId)
    expect(started).toEqual([input.runId])
    expect(abortedRuns).toEqual([oldRunId])
    expect(cancelledWorkflows).toEqual([oldRunId])

    const [oldRun] = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.id, oldRunId))
    expect(oldRun?.status).toBe('cancelled')
    expect(oldRun?.failureReason).toBe('replaced_by_automation')
    const [automation] = await testDb.db
      .select()
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation?.runCount).toBe(1)
    expect(automation?.skipCount).toBe(0)
  })

  it('blocks a third dispatch until pending cancellation completes and never starts the superseded run', async () => {
    const seeded = await seedAutomation('replace')
    const oldRunId = await seedActiveRun(seeded, 'running')
    const started: string[] = []
    const cancelledWorkflows: string[] = []
    const abortedRuns: string[] = []
    let releaseAbort = () => {}
    const abortGate = new Promise<void>((resolve) => {
      releaseAbort = resolve
    })
    let abortCalls = 0
    const env = envWith({
      started,
      cancelledWorkflows,
      abortedRuns,
      onAbort: async () => {
        abortCalls += 1
        await abortGate
      },
    })
    const secondInput = { ...inputFor(seeded), runId: randomUUID() }
    const thirdInput = { ...inputFor(seeded), runId: randomUUID() }

    const secondPromise = startAutomationRun(env, secondInput)
    await waitUntil(() => abortCalls >= 1)
    const thirdPromise = startAutomationRun(env, thirdInput)
    await waitUntil(() => abortCalls >= 2)

    // Neither replacement starts while the running predecessor cannot be aborted.
    expect(started).toEqual([])
    releaseAbort()

    const [secondResult, thirdResult] = await Promise.all([
      secondPromise,
      thirdPromise,
    ])
    expect(secondResult.isErr()).toBe(true)
    expect(thirdResult.isOk()).toBe(true)
    expect(thirdResult.unwrap().runId).toBe(thirdInput.runId)
    expect(started).toEqual([thirdInput.runId])
    expect(abortedRuns.every((id) => id === oldRunId)).toBe(true)
    expect(cancelledWorkflows).toContain(oldRunId)
    expect(cancelledWorkflows).toContain(secondInput.runId)

    const runs = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.automationId, seeded.automationId))
    const cancelledIds = runs
      .filter((run) => run.status === 'cancelled')
      .map((run) => run.id)
      .sort()
    expect(cancelledIds).toEqual([oldRunId, secondInput.runId].sort())
    expect(
      runs.filter((run) => run.status === 'queued').map((run) => run.id),
    ).toEqual([thirdInput.runId])
    const [automation] = await testDb.db
      .select()
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation?.runCount).toBe(2)
  })

  it('keeps a failed predecessor cancellation retryable and never starts the replacement', async () => {
    const seeded = await seedAutomation('replace')
    const oldRunId = await seedActiveRun(seeded, 'running')
    const started: string[] = []
    const cancelledWorkflows: string[] = []
    const abortedRuns: string[] = []
    let failAbort = true
    const env = envWith({
      started,
      cancelledWorkflows,
      abortedRuns,
      onAbort: async () => {
        if (failAbort) throw new Error('synthetic abort failure detail')
      },
    })
    const failedInput = { ...inputFor(seeded), runId: randomUUID() }

    const failedResult = await startAutomationRun(env, failedInput)
    expect(failedResult.isErr()).toBe(true)
    expect(started).toEqual([])

    const [oldRun] = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.id, oldRunId))
    expect(oldRun?.status).toBe('running')
    expect(oldRun?.cancelRequestedAt).not.toBeNull()
    const [failedRun] = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.id, failedInput.runId))
    expect(failedRun?.status).toBe('failed')
    expect(failedRun?.failureReason).toBe('workflow_start_failed')
    expect(failedRun?.error).toBe('workflow_start_failed')
    expect(JSON.stringify(failedRun)).not.toContain('synthetic abort')

    failAbort = false
    const retryInput = { ...inputFor(seeded), runId: randomUUID() }
    const retryResult = await startAutomationRun(env, retryInput)
    expect(retryResult.isOk()).toBe(true)
    expect(started).toEqual([retryInput.runId])
    expect(abortedRuns).toEqual([oldRunId, oldRunId])

    const [cancelledOld] = await testDb.db
      .select()
      .from(schema.automationRun)
      .where(eq(schema.automationRun.id, oldRunId))
    expect(cancelledOld?.status).toBe('cancelled')
    expect(cancelledOld?.failureReason).toBe('replaced_by_automation')
    const [automation] = await testDb.db
      .select()
      .from(schema.automation)
      .where(eq(schema.automation.id, seeded.automationId))
    expect(automation?.runCount).toBe(1)
  })
})
