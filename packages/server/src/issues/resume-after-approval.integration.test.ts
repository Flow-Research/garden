import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import type * as runtimeDb from '@garden/db/runtime'
import type { RunWorkflowBinding } from '../runtime-bindings'
import { resumeIssueRunsAfterApproval, type IssueRunEnv } from './run-service'

const testDbRef = vi.hoisted(() => ({ url: '', db: undefined as unknown }))

vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof runtimeDb>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === testDbRef.url && testDbRef.db
        ? (testDbRef.db as ReturnType<typeof actual.getPooledDb>)
        : actual.getPooledDb(connectionString),
  }
})

describe('resumeIssueRunsAfterApproval (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    testDbRef.url = testDb.databaseUrl
    testDbRef.db = testDb.db
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  /** A run waiting on its connector approvals, as the run facet leaves it. */
  async function seedWaitingRun(
    requestStatuses: ('pending' | 'approved' | 'denied')[],
  ) {
    const workspaceId = randomUUID()
    const userId = randomUUID()
    const agentId = randomUUID()
    const issueId = randomUUID()
    const runId = randomUUID()
    const capabilityId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Approval resume workspace',
      slug: `approval-resume-${workspaceId}`,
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
      title: 'Post a comment',
      createdBy: userId,
    })
    await testDb.db.insert(schema.issueRun).values({
      id: runId,
      workspaceId,
      issueId,
      agentId,
      hostName: agentId,
      status: 'waiting_for_approval',
      workflowInstanceId: runId,
    })
    await testDb.db.insert(schema.capability).values({
      id: capabilityId,
      connectorType: 'github',
      name: `resume_probe_${capabilityId}`,
      riskClass: 'send_external',
    })
    const requests = requestStatuses.map((status) => ({
      id: randomUUID(),
      status,
    }))
    await testDb.db.insert(schema.permissionRequest).values(
      requests.map(({ id, status }) => ({
        id,
        agentId,
        kind: 'connector_write' as const,
        capabilityId,
        runId,
        issueId,
        argsJson: { body: 'Shipped' },
        toolCallId: `call-${id}`,
        status,
        resolvedAt: status === 'pending' ? null : new Date(),
      })),
    )
    const requestIds = requests.map((request) => request.id)
    await testDb.db.insert(schema.issueRunEvent).values({
      id: randomUUID(),
      workspaceId,
      issueId,
      runId,
      seq: 1,
      eventType: 'issue_run:approval_requested',
      stream: 'system',
      level: 'warn',
      message: 'Waiting for approval',
      payload: { permission_request_ids: requestIds },
    })
    return { workspaceId, userId, runId, requestIds }
  }

  function workflowSpy() {
    const sent: { instanceId: string; payload: unknown }[] = []
    const binding: RunWorkflowBinding = {
      get: async (instanceId) => ({
        sendEvent: async (event) => {
          sent.push({ instanceId, payload: event.payload })
        },
        status: async () => ({ status: 'waiting' }),
      }),
    }
    const env: IssueRunEnv = {
      HYPERDRIVE: { connectionString: testDb.databaseUrl },
      RUN_WORKFLOW: binding,
      AgentDO: {
        idFromName: (name: string) => ({ toString: () => name }),
        get: () => ({
          startIssueRunWorkflow: async () => {},
          cancelIssueRun: async () => {},
        }),
      },
    }
    return { env, sent }
  }

  async function resolvedEvents(runId: string) {
    const events = await testDb.db
      .select({
        message: schema.issueRunEvent.message,
        payload: schema.issueRunEvent.payload,
      })
      .from(schema.issueRunEvent)
      .where(eq(schema.issueRunEvent.runId, runId))
    return events.filter(
      (event) =>
        (event.payload as { kind?: unknown } | null)?.kind ===
        'approval_resolved',
    )
  }

  it('resumes a run once its last approval is decided', async () => {
    const seeded = await seedWaitingRun(['approved'])
    const { env, sent } = workflowSpy()

    const result = await resumeIssueRunsAfterApproval(env, {
      workspaceId: seeded.workspaceId,
      runIds: [seeded.runId],
      permissionRequestIds: seeded.requestIds,
      approved: true,
      actor: { type: 'member', id: seeded.userId },
    })

    expect(result.unwrap()).toEqual({ resumedRunIds: [seeded.runId] })
    expect(sent).toEqual([
      { instanceId: seeded.runId, payload: { kind: 'resume' } },
    ])
    expect(await resolvedEvents(seeded.runId)).toMatchObject([
      { message: 'Approval granted', payload: { approved: true } },
    ])
  })

  it('also resumes after a denial so the run can fail with its cause', async () => {
    const seeded = await seedWaitingRun(['denied'])
    const { env, sent } = workflowSpy()

    await resumeIssueRunsAfterApproval(env, {
      workspaceId: seeded.workspaceId,
      runIds: [seeded.runId],
      permissionRequestIds: seeded.requestIds,
      approved: false,
      actor: { type: 'member', id: seeded.userId },
    })

    expect(sent).toHaveLength(1)
    expect(await resolvedEvents(seeded.runId)).toMatchObject([
      { message: 'Approval denied', payload: { approved: false } },
    ])
  })

  it('keeps the run waiting while another approval is pending', async () => {
    const seeded = await seedWaitingRun(['approved', 'pending'])
    const { env, sent } = workflowSpy()
    const decidedIds = seeded.requestIds.slice(0, 1)

    const result = await resumeIssueRunsAfterApproval(env, {
      workspaceId: seeded.workspaceId,
      runIds: [seeded.runId],
      permissionRequestIds: decidedIds,
      approved: true,
      actor: { type: 'member', id: seeded.userId },
    })

    expect(result.unwrap()).toEqual({ resumedRunIds: [] })
    expect(sent).toEqual([])
    expect(await resolvedEvents(seeded.runId)).toEqual([])
  })

  it('sends one resume when the decision is repeated', async () => {
    const seeded = await seedWaitingRun(['approved'])
    const { env, sent } = workflowSpy()
    const input = {
      workspaceId: seeded.workspaceId,
      runIds: [seeded.runId],
      permissionRequestIds: seeded.requestIds,
      approved: true,
      actor: { type: 'member' as const, id: seeded.userId },
    }

    await Promise.all([
      resumeIssueRunsAfterApproval(env, input),
      resumeIssueRunsAfterApproval(env, input),
    ])

    expect(sent).toHaveLength(1)
    expect(await resolvedEvents(seeded.runId)).toHaveLength(1)
  })

  it('ignores a run in another workspace', async () => {
    const seeded = await seedWaitingRun(['approved'])
    const { env, sent } = workflowSpy()

    const result = await resumeIssueRunsAfterApproval(env, {
      workspaceId: randomUUID(),
      runIds: [seeded.runId],
      permissionRequestIds: seeded.requestIds,
      approved: true,
      actor: { type: 'member', id: seeded.userId },
    })

    expect(result.unwrap()).toEqual({ resumedRunIds: [] })
    expect(sent).toEqual([])
  })
})
