import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { Pool } from 'pg'
import { startTestDb, type TestDb } from '@garden/db/testing'
import * as schema from '@garden/db/schema'
import {
  loadSettledToolCall,
  resolveConnectorWritePermissionRequests,
} from './permission-request'

let testDb: TestDb

beforeAll(async () => {
  testDb = await startTestDb()
}, 120000)

afterAll(async () => {
  await testDb?.cleanup()
})

type RequestSeed = Partial<
  Pick<
    typeof schema.permissionRequest.$inferInsert,
    'argsJson' | 'expiresAt' | 'requestedAt' | 'status' | 'toolCallId'
  >
>

/** One agent with one capability per request, all on one tool call by default. */
async function seedCall(requests: RequestSeed[]) {
  const workspaceId = randomUUID()
  const userId = randomUUID()
  const agentId = randomUUID()
  const toolCallId = `tool-${randomUUID()}`
  await testDb.db
    .insert(schema.user)
    .values({ id: userId, email: `${userId}@example.test` })
  await testDb.db
    .insert(schema.organization)
    .values({ id: workspaceId, name: 'Workspace', slug: workspaceId })
  await testDb.db.insert(schema.agent).values({
    id: agentId,
    workspaceId,
    ownerUserId: userId,
    name: 'Agent',
  })
  const requestIds: string[] = []
  for (const request of requests) {
    const capabilityId = randomUUID()
    const requestId = randomUUID()
    await testDb.db.insert(schema.capability).values({
      id: capabilityId,
      connectorType: 'github',
      name: `github.${capabilityId}`,
      riskClass: 'write',
    })
    await testDb.db.insert(schema.permissionRequest).values({
      id: requestId,
      agentId,
      kind: 'connector_write',
      capabilityId,
      argsJson: { comment: 'hello' },
      toolCallId,
      status: 'pending',
      ...request,
    })
    requestIds.push(requestId)
  }
  /** Decides one request, as an Inbox card does. */
  const resolve = (approved: boolean, permissionRequestId = requestIds[0]) =>
    resolveConnectorWritePermissionRequests({
      approved,
      actorUserId: userId,
      db: testDb.db,
      permissionRequestId,
      workspaceId,
    }).then((result) => result.unwrap())
  /** Decides the whole call, as the chat card does. */
  const resolveCall = (approved: boolean) =>
    resolveConnectorWritePermissionRequests({
      approved,
      actorUserId: userId,
      db: testDb.db,
      toolCallId,
      workspaceId,
    }).then((result) => result.unwrap())
  const loadSettled = () =>
    loadSettledToolCall({ db: testDb.db, agentId, toolCallId }).then((result) =>
      result.unwrap(),
    )
  return {
    loadSettled,
    requestIds,
    resolve,
    resolveCall,
    toolCallId,
    userId,
    workspaceId,
  }
}

async function seedPendingRequest() {
  const { requestIds, ...seeded } = await seedCall([{}])
  return { ...seeded, requestId: requestIds[0]! }
}

/** Blocks until a statement in this database waits on a row lock. */
async function waitForLockWait() {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const { rows } = await testDb.pool.query<{ waiting: number }>(
      `select count(*)::int as waiting
         from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    )
    if ((rows[0]?.waiting ?? 0) > 0) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('the deciding UPDATE never blocked on the row lock')
}

it('refuses a request that capability sync expires while the decision waits on the row lock', async () => {
  const seeded = await seedPendingRequest()
  const blocker = new Pool({ connectionString: testDb.databaseUrl })
  const client = await blocker.connect()
  try {
    await client.query('begin')
    // Hold the row lock without touching expiry, so the deciding UPDATE is
    // already built (with whatever clock it captured) when it blocks here.
    await client.query(
      'select id from permission_request where id = $1 for update',
      [seeded.requestId],
    )

    const resolution = resolveConnectorWritePermissionRequests({
      approved: true,
      actorUserId: seeded.userId,
      db: testDb.db,
      permissionRequestId: seeded.requestId,
      workspaceId: seeded.workspaceId,
    })
    await waitForLockWait()
    // Capability sync now expires the pending request while the decision
    // waits on the lock, then commits and releases it.
    await client.query(
      'update permission_request set expires_at = clock_timestamp() where id = $1',
      [seeded.requestId],
    )
    await client.query('commit')

    const result = await resolution
    expect(result.isOk()).toBe(true)
    if (result.isErr()) return
    expect(result.value.toolCallIds).toEqual([])
    expect(result.value.expiredToolCallIds).toEqual([seeded.toolCallId])

    const stored = await testDb.db
      .select({ status: schema.permissionRequest.status })
      .from(schema.permissionRequest)
      .where(eq(schema.permissionRequest.id, seeded.requestId))
    expect(stored[0]?.status).toBe('pending')

    const audits = await testDb.db
      .select({ id: schema.toolCallAudit.id })
      .from(schema.toolCallAudit)
      .where(eq(schema.toolCallAudit.toolCallId, seeded.toolCallId))
    expect(audits).toEqual([])
  } finally {
    client.release()
    await blocker.end()
  }
})

it('returns a call once when it holds one request per capability', async () => {
  const seeded = await seedCall([{}, {}])
  const outcome = await seeded.resolveCall(true)
  expect([...outcome.permissionRequestIds].sort()).toEqual(
    [...seeded.requestIds].sort(),
  )
  expect(outcome.toolCallIds).toEqual([seeded.toolCallId])
  const audits = await testDb.db
    .select({ id: schema.toolCallAudit.id })
    .from(schema.toolCallAudit)
    .where(eq(schema.toolCallAudit.toolCallId, seeded.toolCallId))
  expect(audits).toHaveLength(2)
})

it('keeps a call pending until its last request is approved', async () => {
  const seeded = await seedCall([{}, { argsJson: { comment: 'other' } }])
  const first = await seeded.resolve(true)
  expect(first.toolCallIds).toEqual([])
  expect(first.pendingToolCallIds).toEqual([seeded.toolCallId])

  const second = await seeded.resolve(true, seeded.requestIds[1])
  expect(second.toolCallIds).toEqual([seeded.toolCallId])
  expect(second.pendingToolCallIds).toEqual([])
})

it('denies the whole call when one of its requests is denied', async () => {
  const seeded = await seedCall([{}, { argsJson: { comment: 'other' } }])
  const denied = await seeded.resolve(false)
  expect(denied.deniedToolCallIds).toEqual([seeded.toolCallId])

  // The denial expired the sibling, so a later approval cannot revive the call.
  const late = await seeded.resolve(true, seeded.requestIds[1])
  expect(late.permissionRequestIds).toEqual([])
  expect(late.toolCallIds).toEqual([])
  expect(late.settledToolCalls).toEqual([
    { approved: false, toolCallId: seeded.toolCallId },
  ])
})

it('never approves a call that holds an expired request', async () => {
  const seeded = await seedCall([
    {},
    { expiresAt: new Date(Date.now() - 1000) },
  ])
  const outcome = await seeded.resolve(true)
  expect(outcome.permissionRequestIds).toEqual([seeded.requestIds[0]])
  expect(outcome.toolCallIds).toEqual([])
  expect(outcome.expiredToolCallIds).toEqual([seeded.toolCallId])
})

it('leaves a separate call with the same arguments to its own decision', async () => {
  const otherCallId = `tool-${randomUUID()}`
  const seeded = await seedCall([{}, { toolCallId: otherCallId }])
  const first = await seeded.resolve(true)
  expect(first.toolCallIds).toEqual([seeded.toolCallId])

  const second = await seeded.resolve(true, seeded.requestIds[1])
  expect(second.toolCallIds).toEqual([otherCallId])
})

it('reports a call as pending when another approver settled only part of it', async () => {
  const seeded = await seedCall([{}, { argsJson: { comment: 'other' } }])
  const blocker = new Pool({ connectionString: testDb.databaseUrl })
  const client = await blocker.connect()
  try {
    await client.query('begin')
    // The first approver commits after this decision has loaded the request.
    await client.query(
      `update permission_request set status = 'approved', resolved_at = now() where id = $1`,
      [seeded.requestIds[0]],
    )
    const resolution = seeded.resolve(true)
    await waitForLockWait()
    await client.query('commit')

    const outcome = await resolution
    expect(outcome.permissionRequestIds).toEqual([])
    expect(outcome.settledToolCalls).toEqual([])
    expect(outcome.pendingToolCallIds).toEqual([seeded.toolCallId])
  } finally {
    client.release()
    await blocker.end()
  }
})

it('approves only the request an Inbox card shows', async () => {
  const seeded = await seedCall([{}, {}])
  const outcome = await seeded.resolve(true)
  expect(outcome.permissionRequestIds).toEqual([seeded.requestIds[0]])
  expect(outcome.toolCallIds).toEqual([])
  expect(outcome.pendingToolCallIds).toEqual([seeded.toolCallId])
})

it('never approves a call after sync revoked one of its approvals', async () => {
  const seeded = await seedCall([
    { status: 'approved', expiresAt: new Date(Date.now() - 1000) },
    {},
  ])
  const outcome = await seeded.resolve(true, seeded.requestIds[1])
  expect(outcome.toolCallIds).toEqual([])
  expect(outcome.expiredToolCallIds).toEqual([seeded.toolCallId])
})

it('approves a call when a new request replaced a revoked approval', async () => {
  const seeded = await seedCall([
    {
      status: 'approved',
      expiresAt: new Date(Date.now() - 1000),
      requestedAt: new Date(Date.now() - 60_000),
    },
    {},
  ])
  const [revoked] = await testDb.db
    .select({ capabilityId: schema.permissionRequest.capabilityId })
    .from(schema.permissionRequest)
    .where(eq(schema.permissionRequest.id, seeded.requestIds[0]!))
  await testDb.db
    .update(schema.permissionRequest)
    .set({ capabilityId: revoked!.capabilityId })
    .where(eq(schema.permissionRequest.id, seeded.requestIds[1]!))

  const outcome = await seeded.resolve(true, seeded.requestIds[1])
  expect(outcome.toolCallIds).toEqual([seeded.toolCallId])
})

it('reads a stored decision only once the whole call is settled', async () => {
  const seeded = await seedCall([{}, {}])
  expect(await seeded.loadSettled()).toBeNull()
  await seeded.resolve(true)
  expect(await seeded.loadSettled()).toBeNull()
  await seeded.resolve(true, seeded.requestIds[1])
  expect(await seeded.loadSettled()).toBe('approved')
})
