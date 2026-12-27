import { randomUUID } from 'node:crypto'
import { startTestDb, type TestDb } from '@garden/db/testing'
import * as schema from '@garden/db/schema'
import { eq, and } from 'drizzle-orm'
import { Effect } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as ServerDb from './db'
import { syncCapabilities } from './capability-sync'

const mockGetDb = vi.hoisted(() => vi.fn())
const mockLoadExecutorCatalog = vi.hoisted(() => vi.fn())

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof ServerDb>()
  return { ...actual, getDb: mockGetDb }
})

vi.mock('./executor-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./executor-runtime')>()
  return { ...actual, loadExecutorCatalog: mockLoadExecutorCatalog }
})

describe('Executor capability sync', () => {
  let testDb: TestDb
  let workspaceId: string
  let userId: string
  let agentId: string

  beforeAll(async () => {
    testDb = await startTestDb()
    mockGetDb.mockResolvedValue(testDb.db)
    workspaceId = randomUUID()
    userId = randomUUID()
    agentId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Capability sync workspace',
      slug: `capability-sync-${workspaceId}`,
    })
    await testDb.db.insert(schema.user).values({
      id: userId,
      email: `${userId}@example.com`,
      name: 'Capability sync owner',
    })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: userId,
      name: 'Capability sync agent',
    })
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('stores Gmail risk and seeds ask grants from Executor catalog behavior', async () => {
    const send = {
      address: 'gmail.users.messages.send',
      name: 'gmail.users.messages.send',
      description: 'Send a Gmail message',
      integration: 'google_gmail',
      connection: 'gmail',
      owner: 'user' as const,
      requiresApproval: false,
      mayElicit: false,
    }
    const list = {
      ...send,
      address: 'gmail.users.messages.list',
      name: 'gmail.users.messages.list',
      requiresApproval: true,
    }
    const sendWithApproval = { ...send, requiresApproval: true }
    const unlistedWrite = {
      ...send,
      name: 'gmail.unlisted.write',
      requiresApproval: true,
    }
    const unlistedRead = {
      ...send,
      name: 'gmail.unlisted.read',
      requiresApproval: false,
    }
    const missingApproval = { ...send }
    Reflect.deleteProperty(missingApproval, 'requiresApproval')

    for (const tool of [
      send,
      sendWithApproval,
      list,
      unlistedWrite,
      unlistedRead,
      missingApproval,
    ]) {
      mockLoadExecutorCatalog.mockReturnValue(
        Effect.succeed({ integrations: [], connections: [], tools: [tool] }),
      )
      await Effect.runPromise(syncCapabilities('gmail', userId, workspaceId))
      const [stored] = await testDb.db
        .select()
        .from(schema.capability)
        .where(
          and(
            eq(schema.capability.connectorType, 'gmail'),
            eq(schema.capability.name, tool.name),
          ),
        )
      expect(stored, `stored capability ${tool.name}`).toBeDefined()
      expect(stored?.riskClass, `risk for ${tool.name}`).toBe(
        tool.name === 'gmail.users.messages.send'
          ? 'send_external'
          : tool.name === 'gmail.users.messages.list' ||
              tool.name === 'gmail.unlisted.write'
            ? 'write'
            : 'read',
      )
      const grants = stored
        ? await testDb.db
            .select()
            .from(schema.permissionGrant)
            .where(
              and(
                eq(schema.permissionGrant.agentId, agentId),
                eq(schema.permissionGrant.capabilityId, stored.id),
              ),
            )
        : []
      expect(grants.map((grant) => grant.trustLevel)).toEqual([
        tool.name === 'gmail.users.messages.send'
          ? 'ask'
          : tool.name === 'gmail.users.messages.list' ||
              tool.name === 'gmail.unlisted.write'
            ? 'allow'
            : 'auto',
      ])
    }
  })
})
