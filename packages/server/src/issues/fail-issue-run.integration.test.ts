import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as DbRuntime from '@garden/db/runtime'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { failIssueRun } from './run-service'

const testDbRef = vi.hoisted(() => ({
  url: '',
  db: undefined as TestDb['db'] | undefined,
}))

vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof DbRuntime>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === testDbRef.url && testDbRef.db
        ? testDbRef.db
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

  async function seedRun() {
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
      status: 'queued',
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

  it('keeps the run live when its event cannot be saved, so a retry can finish', async () => {
    const seeded = await seedRun()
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
    expect(live.events.map((event) => event.eventType)).toEqual([
      'issue_run:queued',
    ])

    const retried = await failIssueRun(env(), { runId: seeded.runId, failure })
    expect(retried.unwrap()).toEqual({ closed: true })
    const failed = await readState(seeded.runId, seeded.issueId)
    expect(failed.run).toMatchObject({
      status: 'failed',
      error: 'memory_limit',
    })
    expect(failed.issue?.activeRunId).toBeNull()
    expect(failed.events.map((event) => [event.seq, event.eventType])).toEqual([
      [1, 'issue_run:queued'],
      [2, 'issue_run:failed'],
    ])
    expect(failed.events[1]?.payload).toEqual({
      failure: { cause: 'memory_limit' },
    })
    expect(
      (await failIssueRun(env(), { runId: seeded.runId, failure })).unwrap(),
    ).toEqual({ closed: false })
    expect(await readState(seeded.runId, seeded.issueId)).toEqual(failed)
  })
})
