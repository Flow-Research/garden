import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import {
  TEST_DB_HOOK_TIMEOUT_MS,
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamRow,
  seedUser,
  seedWorkspace,
  type FakeRole,
} from '../teams/-fixtures'
import { Route as ResolveRoute } from './$id/resolve'

describe('Team owner approvals (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  /**
   * A workspace with two Teams and one pending connector approval that the
   * Technical Team's agent policy held, so `team_id` names Technical.
   */
  async function seed() {
    const fixture = await seedWorkspace(testDb)
    const technicalOwnerId = fixture.memberId
    const financeOwnerId = fixture.otherId
    const technicalId = await seedTeamRow(testDb, {
      workspaceId: fixture.workspaceId,
      name: 'Technical',
      ownerUserId: technicalOwnerId,
    })
    await seedTeamRow(testDb, {
      workspaceId: fixture.workspaceId,
      name: 'Finance',
      ownerUserId: financeOwnerId,
    })
    const capabilityId = randomUUID()
    await testDb.db.insert(schema.capability).values({
      id: capabilityId,
      connectorType: 'github',
      name: `team_probe_${capabilityId}`,
      riskClass: 'write',
    })
    const requestId = randomUUID()
    await testDb.db.insert(schema.permissionRequest).values({
      id: requestId,
      agentId: fixture.activeAgentId,
      kind: 'connector_write',
      capabilityId,
      teamId: technicalId,
      argsJson: { body: 'hello' },
      toolCallId: `call-${requestId}`,
      status: 'pending',
    })
    return { fixture, technicalId, technicalOwnerId, financeOwnerId, requestId }
  }

  async function resolveAs(args: {
    workspaceId: string
    requestId: string
    userId: string
    role: FakeRole
  }) {
    const url = `https://garden.test/api/permission-requests/${args.requestId}/resolve`
    const request = jsonRequest(url, args.workspaceId, 'POST', {
      approved: true,
    })
    return handlerFor(
      ResolveRoute,
      'POST',
    )(
      invocation(
        makeContext({ testDb, userId: args.userId, role: args.role, request }),
        request,
        { id: args.requestId },
        url,
      ),
    )
  }

  async function statusOf(requestId: string) {
    const [row] = await testDb.db
      .select({ status: schema.permissionRequest.status })
      .from(schema.permissionRequest)
      .where(eq(schema.permissionRequest.id, requestId))
    return row?.status
  }

  it('lets the Team owner resolve their Team request', async () => {
    const { fixture, technicalOwnerId, requestId } = await seed()
    const response = await resolveAs({
      workspaceId: fixture.workspaceId,
      requestId,
      userId: technicalOwnerId,
      role: 'member',
    })
    expect(response.status).toBe(200)
    expect(await statusOf(requestId)).toBe('approved')
  })

  it('refuses another Team owner', async () => {
    const { fixture, financeOwnerId, requestId } = await seed()
    const response = await resolveAs({
      workspaceId: fixture.workspaceId,
      requestId,
      userId: financeOwnerId,
      role: 'member',
    })
    expect(response.status).toBe(403)
    expect(await statusOf(requestId)).toBe('pending')
  })

  it('still lets a workspace admin resolve it', async () => {
    const { fixture, requestId } = await seed()
    const response = await resolveAs({
      workspaceId: fixture.workspaceId,
      requestId,
      userId: fixture.adminId,
      role: 'admin',
    })
    expect(response.status).toBe(200)
    expect(await statusOf(requestId)).toBe('approved')
  })

  it('lets only one concurrent resolution commit and writes one audit row', async () => {
    const { fixture, requestId } = await seed()
    const locker = await testDb.pool.connect()
    await locker.query('begin')
    await locker.query(
      'select id from permission_request where id = $1 for update',
      [requestId],
    )

    const resolve = (userId: string) => {
      const url = `https://garden.test/api/permission-requests/${requestId}/resolve`
      const request = jsonRequest(url, fixture.workspaceId, 'POST', {
        approved: true,
      })
      return handlerFor(
        ResolveRoute,
        'POST',
      )(
        invocation(
          makeContext({
            testDb,
            userId,
            role: userId === fixture.adminId ? 'admin' : 'owner',
            request,
          }),
          request,
          { id: requestId },
          url,
        ),
      )
    }

    let waiters = 0
    let responses: Response[] = []
    try {
      const first = resolve(fixture.ownerId)
      const second = resolve(fixture.adminId)
      for (let attempt = 0; attempt < 500; attempt++) {
        const waiting = await testDb.pool.query(
          "select pid from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%update%permission_request%' and pid <> pg_backend_pid()",
        )
        waiters = waiting.rowCount ?? 0
        if (waiters >= 2) break
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10))
      }
      await locker.query('rollback')
      responses = await Promise.all([first, second])
    } finally {
      await locker.query('rollback').then(
        () => undefined,
        () => undefined,
      )
      locker.release()
    }

    expect(waiters).toBeGreaterThanOrEqual(2)
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 409,
    ])
    expect(await statusOf(requestId)).toBe('approved')

    const audits = await testDb.db
      .select({
        resultStatus: schema.toolCallAudit.resultStatus,
        error: schema.toolCallAudit.error,
      })
      .from(schema.toolCallAudit)
      .where(
        and(
          eq(schema.toolCallAudit.workspaceId, fixture.workspaceId),
          eq(schema.toolCallAudit.agentId, fixture.activeAgentId),
        ),
      )
    expect(audits).toEqual([{ resultStatus: 'approved', error: null }])
  })

  it('follows an ownership transfer to the new owner', async () => {
    const { fixture, technicalId, technicalOwnerId, requestId } = await seed()
    const newOwnerId = await seedUser(testDb, fixture.workspaceId, 'member')
    await testDb.db.insert(schema.teamMember).values({
      teamId: technicalId,
      workspaceId: fixture.workspaceId,
      userId: newOwnerId,
      createdBy: fixture.adminId,
    })
    await testDb.db
      .update(schema.team)
      .set({ ownerUserId: newOwnerId })
      .where(eq(schema.team.id, technicalId))

    const previous = await resolveAs({
      workspaceId: fixture.workspaceId,
      requestId,
      userId: technicalOwnerId,
      role: 'member',
    })
    expect(previous.status).toBe(403)

    const current = await resolveAs({
      workspaceId: fixture.workspaceId,
      requestId,
      userId: newOwnerId,
      role: 'member',
    })
    expect(current.status).toBe(200)
    expect(await statusOf(requestId)).toBe('approved')
  })
})
