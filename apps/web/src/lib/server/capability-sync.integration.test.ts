import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { startTestDb, type TestDb } from '@garden/db/testing'
import * as schema from '@garden/db/schema'
import {
  revokeConnectorCapabilityAccess,
  syncCapabilities,
} from './capability-sync'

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

it('resets grants and expires open requests for every workspace when risk rises', async () => {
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
    await testDb.db.insert(schema.permissionRequest).values({
      id: randomUUID(),
      agentId,
      capabilityId,
      status: 'pending',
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

  const requests = await testDb.db
    .select({
      expiresAt: schema.permissionRequest.expiresAt,
      status: schema.permissionRequest.status,
    })
    .from(schema.permissionRequest)
    .where(eq(schema.permissionRequest.capabilityId, capabilityId))
  expect(requests.map((request) => request.status).sort()).toEqual([
    'approved',
    'approved',
    'pending',
    'pending',
  ])
  for (const request of requests) {
    expect(request.expiresAt).not.toBeNull()
  }
})

it('records the stricter default for agents trusting a tool only through a connection grant', async () => {
  const userId = randomUUID()
  await testDb.db
    .insert(schema.user)
    .values({ id: userId, email: `${userId}@example.test` })
  const syncing = await seedWorkspace(userId, 'Syncing workspace')
  const other = await seedWorkspace(userId, 'Other workspace')

  const capabilityId = randomUUID()
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'discord',
    name: 'discord_send_message',
    riskClass: 'read',
    schemaHash: '',
  })
  // The other workspace's agent trusts every Discord tool through a looser
  // connection grant and has no tool-level row to reset.
  await testDb.db.insert(schema.connectionGrant).values({
    id: randomUUID(),
    agentId: other.agentId,
    connectorId: 'discord',
    trustLevel: 'auto',
    grantedBy: userId,
  })

  await Effect.runPromise(
    syncCapabilities('discord', userId, syncing.workspaceId),
  )

  const grants = await testDb.db
    .select({
      agentId: schema.permissionGrant.agentId,
      trustLevel: schema.permissionGrant.trustLevel,
      grantedBy: schema.permissionGrant.grantedBy,
    })
    .from(schema.permissionGrant)
    .where(eq(schema.permissionGrant.capabilityId, capabilityId))
  expect(grants).toContainEqual({
    agentId: other.agentId,
    trustLevel: 'ask',
    grantedBy: userId,
  })
})

it('revokes grants when a connection is removed by its Executor slug', async () => {
  const userId = randomUUID()
  await testDb.db
    .insert(schema.user)
    .values({ id: userId, email: `${userId}@example.test` })
  const workspace = await seedWorkspace(userId, 'Slug workspace')

  const capabilityId = randomUUID()
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'gmail',
    name: 'send_email',
    riskClass: 'send_external',
    schemaHash: '',
  })
  await testDb.db.insert(schema.permissionGrant).values({
    id: randomUUID(),
    agentId: workspace.agentId,
    capabilityId,
    trustLevel: 'allow',
    grantedBy: userId,
  })
  const requestId = randomUUID()
  await testDb.db.insert(schema.permissionRequest).values({
    id: requestId,
    agentId: workspace.agentId,
    capabilityId,
    status: 'pending',
    argsJson: {},
  })

  // The connection client sends the Executor integration slug, not the
  // Garden connector id the capability rows use.
  await Effect.runPromise(
    revokeConnectorCapabilityAccess({
      connectorId: 'google_gmail',
      workspaceId: workspace.workspaceId,
    }),
  )

  const grants = await testDb.db
    .select({ id: schema.permissionGrant.id })
    .from(schema.permissionGrant)
    .where(eq(schema.permissionGrant.capabilityId, capabilityId))
  expect(grants).toHaveLength(0)

  const [request] = await testDb.db
    .select({ expiresAt: schema.permissionRequest.expiresAt })
    .from(schema.permissionRequest)
    .where(eq(schema.permissionRequest.id, requestId))
  expect(request?.expiresAt).not.toBeNull()
})

it('scopes personal connection revocation to the owning member agent', async () => {
  const owner = randomUUID()
  const otherOwner = randomUUID()
  await testDb.db.insert(schema.user).values([
    { id: owner, email: `${owner}@example.test` },
    { id: otherOwner, email: `${otherOwner}@example.test` },
  ])
  const first = await seedWorkspace(owner, 'Personal one')
  const otherAgentId = randomUUID()
  await testDb.db.insert(schema.agent).values({
    id: otherAgentId,
    workspaceId: first.workspaceId,
    ownerUserId: otherOwner,
    name: 'Other member agent',
  })
  const capabilityId = randomUUID()
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'gmail',
    name: 'send_draft',
    riskClass: 'send_external',
  })
  await testDb.db.insert(schema.permissionGrant).values([
    {
      id: randomUUID(),
      agentId: first.agentId,
      capabilityId,
      trustLevel: 'allow',
      grantedBy: owner,
    },
    {
      id: randomUUID(),
      agentId: otherAgentId,
      capabilityId,
      trustLevel: 'allow',
      grantedBy: otherOwner,
    },
  ])
  const pendingRequestId = randomUUID()
  await testDb.db.insert(schema.permissionRequest).values({
    id: pendingRequestId,
    agentId: otherAgentId,
    capabilityId,
    status: 'pending',
    argsJson: {},
  })
  await Effect.runPromise(
    revokeConnectorCapabilityAccess({
      connectorId: 'gmail',
      workspaceId: first.workspaceId,
      ownerUserId: owner,
    }),
  )
  const grants = await testDb.db
    .select({ agentId: schema.permissionGrant.agentId })
    .from(schema.permissionGrant)
    .where(eq(schema.permissionGrant.capabilityId, capabilityId))
  expect(grants).toEqual([{ agentId: otherAgentId }])
  const [otherRequest] = await testDb.db
    .select({ expiresAt: schema.permissionRequest.expiresAt })
    .from(schema.permissionRequest)
    .where(eq(schema.permissionRequest.id, pendingRequestId))
  expect(otherRequest?.expiresAt).toBeNull()
})

it('keeps an ask grant when a connection is removed', async () => {
  const userId = randomUUID()
  await testDb.db
    .insert(schema.user)
    .values({ id: userId, email: `${userId}@example.test` })
  const workspace = await seedWorkspace(userId, 'Restricted workspace')
  const capabilityId = randomUUID()
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'gmail',
    name: 'gmail.users.drafts.update',
    riskClass: 'write',
  })
  await testDb.db.insert(schema.permissionGrant).values({
    id: randomUUID(),
    agentId: workspace.agentId,
    capabilityId,
    trustLevel: 'ask',
    grantedBy: userId,
  })

  await Effect.runPromise(
    revokeConnectorCapabilityAccess({
      connectorId: 'google_gmail',
      workspaceId: workspace.workspaceId,
      ownerUserId: userId,
    }),
  )

  // Without the row, a write tool falls back to its `allow` default.
  const grants = await testDb.db
    .select({ trustLevel: schema.permissionGrant.trustLevel })
    .from(schema.permissionGrant)
    .where(eq(schema.permissionGrant.capabilityId, capabilityId))
  expect(grants).toEqual([{ trustLevel: 'ask' }])
})
