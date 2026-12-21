import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { startTestDb, type TestDb } from '@garden/db/testing'
import * as schema from '@garden/db/schema'
import { syncCapabilities } from './capability-sync'

const state = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('./db', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getDb: async () => state.db,
}))
vi.mock('./env', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  appEnv: {},
}))

let testDb: TestDb

beforeAll(async () => {
  testDb = await startTestDb()
  state.db = testDb.db
}, 120000)

afterAll(async () => {
  await testDb?.cleanup()
})

async function seedWorkspace(ownerUserId: string, name: string) {
  const workspaceId = randomUUID()
  const agentId = randomUUID()
  await testDb.db
    .insert(schema.organization)
    .values({ id: workspaceId, name, slug: workspaceId })
  await testDb.db.insert(schema.agent).values({
    id: agentId,
    workspaceId,
    ownerUserId,
    name,
  })
  return { workspaceId, agentId }
}

it('resets grants and reusable approvals for every workspace when risk rises', async () => {
  const userId = randomUUID()
  await testDb.db
    .insert(schema.user)
    .values({ id: userId, email: `${userId}@example.test` })
  const syncing = await seedWorkspace(userId, 'Syncing workspace')
  const other = await seedWorkspace(userId, 'Other workspace')

  const capabilityId = randomUUID()
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'github',
    name: 'merge_pull_request',
    riskClass: 'read',
    schemaHash: '',
  })

  for (const agentId of [syncing.agentId, other.agentId]) {
    await testDb.db.insert(schema.permissionGrant).values({
      id: randomUUID(),
      agentId,
      capabilityId,
      trustLevel: 'auto',
      grantedBy: userId,
    })
    await testDb.db.insert(schema.permissionRequest).values({
      id: randomUUID(),
      agentId,
      capabilityId,
      status: 'approved',
      resolvedAt: new Date(),
      argsJson: {},
    })
  }

  await Effect.runPromise(
    syncCapabilities('github', userId, syncing.workspaceId),
  )

  const grants = await testDb.db
    .select({
      agentId: schema.permissionGrant.agentId,
      trustLevel: schema.permissionGrant.trustLevel,
    })
    .from(schema.permissionGrant)
    .where(eq(schema.permissionGrant.capabilityId, capabilityId))
  expect(grants).toEqual(
    expect.arrayContaining([
      { agentId: syncing.agentId, trustLevel: 'ask' },
      { agentId: other.agentId, trustLevel: 'ask' },
    ]),
  )

  const approvals = await testDb.db
    .select({
      agentId: schema.permissionRequest.agentId,
      expiresAt: schema.permissionRequest.expiresAt,
    })
    .from(schema.permissionRequest)
    .where(
      and(
        eq(schema.permissionRequest.capabilityId, capabilityId),
        eq(schema.permissionRequest.status, 'approved'),
      ),
    )
  expect(approvals).toHaveLength(2)
  for (const approval of approvals) {
    expect(approval.expiresAt).not.toBeNull()
  }
})
