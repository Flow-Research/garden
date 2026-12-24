import { randomUUID } from 'node:crypto'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '../schema/index.js'
import {
  MIGRATIONS_DIR,
  startTestDb,
  type TestDb,
} from '../testing/container.js'

const sensitiveTools = [
  ['gmail', 'gmail.users.drafts.send'],
  ['gmail', 'gmail.users.messages.send'],
  ['slack', 'slack_create_canvas'],
  ['slack', 'slack_send_message'],
] as const
const unchangedTools = [
  ['gmail', 'gmail.users.messages.list', 'read'],
  ['gmail', 'gmail.users.messages.update', 'write'],
  ['slack', 'slack_list_channels', 'read'],
  ['github', 'github.list_issues', 'read'],
] as const

describe('0082 Executor risk grants migration', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb({ migrationsUpTo: 81 })
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('sets external tools to ask, adds missing grants, and leaves other grants unchanged', async () => {
    const workspaceId = randomUUID()
    const userA = randomUUID()
    const userB = randomUUID()
    const agentA = randomUUID()
    const agentB = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Risk migration workspace',
      slug: `risk-migration-${workspaceId}`,
    })
    await testDb.db.insert(schema.user).values([
      { id: userA, email: `${userA}@example.test`, name: 'Owner A' },
      { id: userB, email: `${userB}@example.test`, name: 'Owner B' },
    ])
    await testDb.db.insert(schema.agent).values([
      { id: agentA, workspaceId, ownerUserId: userA, name: 'Agent A' },
      { id: agentB, workspaceId, ownerUserId: userB, name: 'Agent B' },
    ])
    const capabilities = [...sensitiveTools, ...unchangedTools].map(
      ([connectorType, name, riskClass = 'write']) => ({
        id: randomUUID(),
        connectorType,
        name,
        riskClass,
      }),
    )
    await testDb.db.insert(schema.capability).values(capabilities)
    await testDb.db.insert(schema.permissionGrant).values(
      capabilities.flatMap((capability) =>
        [agentA, agentB]
          .filter(
            (id) =>
              !(
                id === agentB && capability.name === 'gmail.users.messages.send'
              ),
          )
          .map((agentId) => ({
            id: randomUUID(),
            agentId,
            capabilityId: capability.id,
            trustLevel: 'allow',
            grantedBy: agentId === agentA ? userA : userB,
          })),
      ),
    )
    await testDb.db.insert(schema.connectionGrant).values([
      {
        id: randomUUID(),
        agentId: agentA,
        connectorId: 'gmail',
        trustLevel: 'allow',
        grantedBy: userA,
      },
      {
        id: randomUUID(),
        agentId: agentA,
        connectorId: 'slack',
        trustLevel: 'allow',
        grantedBy: userA,
      },
    ])

    await migrate(testDb.db, { migrationsFolder: MIGRATIONS_DIR })

    const storedCapabilities = await testDb.db.select().from(schema.capability)
    for (const [, name] of sensitiveTools) {
      const capability = storedCapabilities.find((row) => row.name === name)
      expect(capability?.riskClass, name).toBe('send_external')
      if (!capability) continue
      const grants = await testDb.db
        .select()
        .from(schema.permissionGrant)
        .where(eq(schema.permissionGrant.capabilityId, capability.id))
      expect(grants.map((grant) => grant.trustLevel)).toEqual(['ask', 'ask'])
      expect(grants.map((grant) => grant.agentId).sort()).toEqual(
        [agentA, agentB].sort(),
      )
    }
    for (const [, name, risk] of unchangedTools) {
      const capability = storedCapabilities.find((row) => row.name === name)
      expect(capability?.riskClass, name).toBe(risk)
      if (!capability) continue
      const grants = await testDb.db
        .select()
        .from(schema.permissionGrant)
        .where(eq(schema.permissionGrant.capabilityId, capability.id))
      expect(grants.map((grant) => grant.trustLevel)).toEqual([
        'allow',
        'allow',
      ])
    }
    expect(
      await testDb.db
        .select({
          connectorId: schema.connectionGrant.connectorId,
          trustLevel: schema.connectionGrant.trustLevel,
        })
        .from(schema.connectionGrant)
        .where(eq(schema.connectionGrant.agentId, agentA))
        .orderBy(schema.connectionGrant.connectorId),
    ).toEqual([
      { connectorId: 'gmail', trustLevel: 'allow' },
      { connectorId: 'slack', trustLevel: 'allow' },
    ])
  })
})
