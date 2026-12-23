import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { failIssueRun, startIssueRun, type IssueRunEnv } from './run-service'

const testDbRef = vi.hoisted(() => ({ url: '', db: undefined as unknown }))

vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@garden/db/runtime')>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === testDbRef.url && testDbRef.db
        ? (testDbRef.db as ReturnType<typeof actual.getPooledDb>)
        : actual.getPooledDb(connectionString),
  }
})

describe('failIssueRun (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    testDbRef.url = testDb.databaseUrl
    testDbRef.db = testDb.db
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function seedRun(status: 'queued' | 'waiting_for_input' | 'succeeded') {
    const workspaceId = randomUUID()
    const userId = randomUUID()
    const agentId = randomUUID()
    const issueId = randomUUID()
    const runId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Crash close workspace',
      slug: `crash-close-${workspaceId}`,
    })
    await testDb.db
      .insert(schema.user)
      .values({ id: userId, email: `${userId}@example.com`, name: 'Owner' })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: userId,
      name: 'Agent',
      hostName: agentId,
    })
    await testDb.db.insert(schema.issue).values({
      id: issueId,
      workspaceId,
      number: 1,
      title: 'Crashed issue',
      createdBy: userId,
    })
    await testDb.db.insert(schema.issueRun).values({
      id: runId,
      workspaceId,
      issueId,
      agentId,
      hostName: agentId,
      status,
      workflowInstanceId: runId,
    })
    await testDb.db.insert(schema.issueRunEvent).values({
      id: randomUUID(),
      workspaceId,
      issueId,
      runId,
      seq: 1,
      eventType: 'issue_run:queued',
      stream: 'system',
      level: 'info',
    })
    await testDb.db
      .update(schema.issue)
      .set({ activeRunId: runId })
      .where(eq(schema.issue.id, issueId))
    return { workspaceId, userId, agentId, issueId, runId }
  }

  const env = () => ({ HYPERDRIVE: { connectionString: testDb.databaseUrl } })
  const failure = {
    cause: 'memory_limit',
    diagnostic: 'private runtime text',
  } as const

  async function readState(runId: string, issueId: string) {
    const [run] = await testDb.db
      .select()
      .from(schema.issueRun)
      .where(eq(schema.issueRun.id, runId))
    const [issue] = await testDb.db
      .select({ activeRunId: schema.issue.activeRunId })
      .from(schema.issue)
      .where(eq(schema.issue.id, issueId))
    const events = await testDb.db
      .select()
      .from(schema.issueRunEvent)
      .where(eq(schema.issueRunEvent.runId, runId))
      .orderBy(schema.issueRunEvent.seq)
    return { run, issue, events }
  }

  it.each(['queued', 'waiting_for_input'] as const)(
    'fails a %s run, releases its issue, and records one public event',
    async (status) => {
      const seeded = await seedRun(status)

      const result = await failIssueRun(env(), {
        runId: seeded.runId,
        failure,
      })

      expect(result.unwrap()).toEqual({ closed: true })
      const state = await readState(seeded.runId, seeded.issueId)
      expect(state.run).toMatchObject({
        status: 'failed',
        error: 'memory_limit',
        resultJson: {
          resolution: 'failed',
          failure: { cause: 'memory_limit' },
        },
      })
      expect(state.run?.finishedAt).toBeInstanceOf(Date)
      expect(state.issue?.activeRunId).toBeNull()
      expect(state.events).toHaveLength(2)
      expect(state.events[1]).toMatchObject({
        seq: 2,
        eventType: 'issue_run:failed',
        level: 'error',
      })
      expect(state.events[1]?.payload).toEqual({
        failure: { cause: 'memory_limit' },
      })
      expect(JSON.stringify(state)).not.toContain('private runtime text')
    },
  )

  it('leaves a finished run unchanged', async () => {
    const seeded = await seedRun('succeeded')
    const before = await readState(seeded.runId, seeded.issueId)

    const result = await failIssueRun(env(), { runId: seeded.runId, failure })

    expect(result.unwrap()).toEqual({ closed: false })
    expect(await readState(seeded.runId, seeded.issueId)).toEqual(before)
  })

  it('closes the run and records the event once when two calls race', async () => {
    const seeded = await seedRun('queued')

    const results = await Promise.all([
      failIssueRun(env(), { runId: seeded.runId, failure }),
      failIssueRun(env(), { runId: seeded.runId, failure }),
    ])

    expect(results.filter((result) => result.unwrap().closed)).toHaveLength(1)
    const state = await readState(seeded.runId, seeded.issueId)
    expect(state.events.map((event) => event.eventType)).toEqual([
      'issue_run:queued',
      'issue_run:failed',
    ])
  })

  it('keeps the run live when its event cannot be saved, so a retry can finish', async () => {
    const seeded = await seedRun('queued')
    await testDb.db.execute(sql`
      alter table issue_run_event
      add constraint reject_failed_event check (event_type <> 'issue_run:failed') not valid
    `)

    const refused = await failIssueRun(env(), { runId: seeded.runId, failure })
    await testDb.db.execute(
      sql`alter table issue_run_event drop constraint reject_failed_event`,
    )

    expect(refused.isErr()).toBe(true)
    const live = await readState(seeded.runId, seeded.issueId)
    expect(live.run?.status).toBe('queued')
    expect(live.issue?.activeRunId).toBe(seeded.runId)

    const retried = await failIssueRun(env(), { runId: seeded.runId, failure })
    expect(retried.unwrap()).toEqual({ closed: true })
  })

  it('does not release an issue that a newer run owns', async () => {
    const seeded = await seedRun('queued')
    const newerRunId = randomUUID()
    const otherAgentId = randomUUID()
    await testDb.db.insert(schema.agent).values({
      id: otherAgentId,
      workspaceId: seeded.workspaceId,
      ownerUserId: seeded.userId,
      name: 'Other agent',
      hostName: otherAgentId,
    })
    await testDb.db.insert(schema.issueRun).values({
      id: newerRunId,
      workspaceId: seeded.workspaceId,
      issueId: seeded.issueId,
      agentId: otherAgentId,
      hostName: otherAgentId,
      workflowInstanceId: newerRunId,
    })
    await testDb.db
      .update(schema.issue)
      .set({ activeRunId: newerRunId })
      .where(eq(schema.issue.id, seeded.issueId))

    await failIssueRun(env(), { runId: seeded.runId, failure })

    const state = await readState(seeded.runId, seeded.issueId)
    expect(state.run?.status).toBe('failed')
    expect(state.issue?.activeRunId).toBe(newerRunId)
  })

  it('lets the same agent start a new run after the crashed one is closed', async () => {
    const seeded = await seedRun('queued')
    const startIssueRunWorkflow = vi.fn(async () => {})
    const startEnv: IssueRunEnv = {
      ...env(),
      AgentDO: {
        idFromName: (name: string) => ({ toString: () => name }),
        get: () => ({ startIssueRunWorkflow, cancelIssueRun: async () => {} }),
      },
    }
    const input = {
      workspaceId: seeded.workspaceId,
      issueId: seeded.issueId,
      agentId: seeded.agentId,
      source: 'manual',
      actor: { type: 'member', id: seeded.userId },
    } as const

    expect((await startIssueRun(startEnv, input)).unwrap()).toEqual({
      kind: 'already_running',
      runId: seeded.runId,
    })
    await failIssueRun(env(), { runId: seeded.runId, failure })

    expect((await startIssueRun(startEnv, input)).unwrap()).toMatchObject({
      kind: 'started',
    })
    expect(startIssueRunWorkflow).toHaveBeenCalledTimes(1)
  })
})
