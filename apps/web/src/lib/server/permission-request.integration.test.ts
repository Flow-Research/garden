import { randomUUID } from 'node:crypto'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from './db'
import { resolveConnectorWritePermissionRequests } from './permission-request'

const TEST_DB_HOOK_TIMEOUT_MS = 120_000

async function seedPendingConnectorWrite(testDb: TestDb) {
  const workspaceId = randomUUID()
  const approverId = randomUUID()
  const denierId = randomUUID()
  const agentId = randomUUID()
  const capabilityId = randomUUID()
  const requestId = randomUUID()
  const toolCallId = `tool-call-${requestId}`

  await testDb.db.insert(schema.user).values([
    { id: approverId, email: `${approverId}@example.com`, name: 'Approver' },
    { id: denierId, email: `${denierId}@example.com`, name: 'Denier' },
  ])
  await testDb.db.insert(schema.organization).values({
    id: workspaceId,
    name: 'Approval race workspace',
    slug: `approval-race-${workspaceId}`,
  })
  await testDb.db.insert(schema.agent).values({
    id: agentId,
    workspaceId,
    ownerUserId: approverId,
    name: 'Garden',
    isDefault: true,
  })
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'github',
    name: `create_issue_comment_${capabilityId}`,
    riskClass: 'write',
  })
  await testDb.db.insert(schema.permissionRequest).values({
    id: requestId,
    agentId,
    capabilityId,
    kind: 'connector_write',
    argsJson: { body: 'hello' },
    toolCallId,
  })

  return {
    agentId,
    approverId,
    capabilityId,
    denierId,
    requestId,
    toolCallId,
    workspaceId,
  }
}

/**
 * Holds each caller at the start of its transaction until `parties` callers
 * have arrived. By then every caller has read the request as pending, so the
 * two decisions race on every run instead of by chance.
 */
function holdTransactionsUntil(db: Db, parties: number): Db {
  let arrived = 0
  let releaseAll!: () => void
  const allArrived = new Promise<void>((resolve) => {
    releaseAll = resolve
  })
  return new Proxy(db, {
    get(target, property) {
      if (property === 'transaction') {
        return async (...args: Parameters<Db['transaction']>) => {
          arrived += 1
          if (arrived === parties) releaseAll()
          await allArrived
          return target.transaction(...args)
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * Pauses the first caller at the start of its transaction, after it has read
 * its matching requests, until the test calls `release`. `reached` resolves
 * once the caller is paused.
 */
function pauseBeforeTransaction(db: Db) {
  let markReached!: () => void
  let release!: () => void
  const reached = new Promise<void>((resolve) => {
    markReached = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const paused = new Proxy(db, {
    get(target, property) {
      if (property === 'transaction') {
        return async (...args: Parameters<Db['transaction']>) => {
          markReached()
          await released
          return target.transaction(...args)
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { db: paused, reached, release }
}

describe('resolveConnectorWritePermissionRequests concurrency (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  it('lets one of two simultaneous decisions win and rejects the other with 409', async () => {
    const fixture = await seedPendingConnectorWrite(testDb)
    const db = holdTransactionsUntil(testDb.db, 2)

    const outcomes = await Promise.all([
      resolveConnectorWritePermissionRequests({
        approved: true,
        actorUserId: fixture.approverId,
        db,
        permissionRequestId: fixture.requestId,
        workspaceId: fixture.workspaceId,
      }),
      resolveConnectorWritePermissionRequests({
        approved: false,
        actorUserId: fixture.denierId,
        db,
        permissionRequestId: fixture.requestId,
        workspaceId: fixture.workspaceId,
      }),
    ])

    const winnerIndex = outcomes.findIndex((outcome) => outcome.isOk())
    const winner = outcomes[winnerIndex]
    const loser = outcomes[1 - winnerIndex]
    const winningStatus = winnerIndex === 0 ? 'approved' : 'denied'
    const winningActor =
      winnerIndex === 0 ? fixture.approverId : fixture.denierId

    expect(outcomes.filter((outcome) => outcome.isOk())).toHaveLength(1)
    expect(loser?.isErr() && loser.error).toMatchObject({
      code: 'permission_request_already_resolved',
      status: 409,
    })
    expect(winner?.isOk() && winner.value.retryToolCalls).toEqual([
      expect.objectContaining({ toolCallId: fixture.toolCallId }),
    ])

    const [storedRequest] = await testDb.db
      .select({
        status: schema.permissionRequest.status,
        resolvedBy: schema.permissionRequest.resolvedBy,
      })
      .from(schema.permissionRequest)
      .where(eq(schema.permissionRequest.id, fixture.requestId))
    expect(storedRequest).toEqual({
      status: winningStatus,
      resolvedBy: winningActor,
    })

    const auditRows = await testDb.db
      .select({ resultStatus: schema.toolCallAudit.resultStatus })
      .from(schema.toolCallAudit)
      .where(eq(schema.toolCallAudit.toolCallId, fixture.toolCallId))
    expect(auditRows).toEqual([{ resultStatus: winningStatus }])
  })

  it('keeps tool call ID lookups limited to pending requests', async () => {
    const fixture = await seedPendingConnectorWrite(testDb)
    const input = {
      approved: true,
      actorUserId: fixture.approverId,
      db: testDb.db,
      toolCallId: fixture.toolCallId,
      workspaceId: fixture.workspaceId,
    }
    const first = await resolveConnectorWritePermissionRequests(input)
    expect(first.isOk()).toBe(true)
    const retry = await resolveConnectorWritePermissionRequests(input)
    expect(retry.isErr() && retry.error).toMatchObject({
      code: 'permission_request_not_found',
      status: 404,
    })
  })

  it('rolls back the whole batch when one matched request was decided first', async () => {
    const fixture = await seedPendingConnectorWrite(testDb)
    const siblingId = randomUUID()
    await testDb.db.insert(schema.permissionRequest).values({
      id: siblingId,
      agentId: fixture.agentId,
      capabilityId: fixture.capabilityId,
      kind: 'connector_write',
      argsJson: { body: 'hello' },
      toolCallId: `tool-call-${siblingId}`,
    })
    const paused = pauseBeforeTransaction(testDb.db)

    const decision = resolveConnectorWritePermissionRequests({
      approved: true,
      actorUserId: fixture.approverId,
      db: paused.db,
      permissionRequestId: fixture.requestId,
      workspaceId: fixture.workspaceId,
    })
    await paused.reached
    // Another decision settles the sibling after this caller matched both.
    await testDb.db
      .update(schema.permissionRequest)
      .set({ status: 'denied', resolvedBy: fixture.denierId })
      .where(eq(schema.permissionRequest.id, siblingId))
    paused.release()
    const outcome = await decision

    const [storedRequest] = await testDb.db
      .select({ status: schema.permissionRequest.status })
      .from(schema.permissionRequest)
      .where(eq(schema.permissionRequest.id, fixture.requestId))
    const auditRows = await testDb.db
      .select({ id: schema.toolCallAudit.id })
      .from(schema.toolCallAudit)
      .where(eq(schema.toolCallAudit.agentId, fixture.agentId))

    expect({
      error: outcome.isErr() && outcome.error,
      clickedRequestStatus: storedRequest?.status,
      auditRows,
    }).toEqual({
      error: expect.objectContaining({
        code: 'permission_request_already_resolved',
        status: 409,
      }),
      clickedRequestStatus: 'pending',
      auditRows: [],
    })
  })
})
