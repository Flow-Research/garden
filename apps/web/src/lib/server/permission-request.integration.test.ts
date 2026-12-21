import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { Pool } from 'pg'
import { startTestDb, type TestDb } from '@garden/db/testing'
import * as schema from '@garden/db/schema'
import { resolveConnectorWritePermissionRequests } from './permission-request'

let testDb: TestDb

beforeAll(async () => {
  testDb = await startTestDb()
}, 120000)

afterAll(async () => {
  await testDb?.cleanup()
})

async function seedPendingRequest() {
  const workspaceId = randomUUID()
  const userId = randomUUID()
  const agentId = randomUUID()
  const capabilityId = randomUUID()
  const requestId = randomUUID()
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
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'github',
    name: `github.${toolCallId}`,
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
  })
  return { requestId, toolCallId, userId, workspaceId }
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
