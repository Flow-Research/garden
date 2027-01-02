import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ToolSet } from 'ai'
import { and, eq, inArray } from 'drizzle-orm'
import * as schema from '@garden/db/schema'
import type * as runtimeDb from '@garden/db/runtime'
import { buildMcpAiToolKey } from '@garden/connectors/capabilities'
import { Result } from 'better-result'
import { startTestDb, type TestDb } from '@garden/db/testing'
import {
  RuntimeMcpController,
  type McpHost,
  type ThreadRuntimeIdentity,
} from './runtime-mcp-controller'
import { executorCallAuthority } from './executor-codemode'

const dbFactory = vi.hoisted(() => ({
  getPooledDb: vi.fn<typeof runtimeDb.getPooledDb>(),
}))

/**
 * Reuses the real test DB client so runtime pools cannot outlive the container.
 * Separate pools raised 57P01 during teardown. Follows the test pattern in
 * packages/server/src/issues/list-issues.integration.test.ts.
 */
vi.mock('@garden/db/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof runtimeDb>()),
  getPooledDb: dbFactory.getPooledDb,
}))

const EXECUTOR_TOOL = 'execute'
const GMAIL_LIST_CODE =
  'await tools.google_gmail.user.gmail.gmail.users.messages.list({ userId: "me" })'
/** A Gmail tool that Garden's registry does not list. */
const UNLISTED_TOOL = 'gmail.users.settings.updateVacation'
const UNLISTED_CODE = `await tools.google_gmail.user.gmail.${UNLISTED_TOOL}({})`
const UNKNOWN_CODE = 'await tools.custom_crm.user.main.get_record({})'

type Seeded = {
  ownerId: string
  workspaceId: string
  agentId: string
  capabilityId: string
}

let testDb: TestDb

async function seedBase(trustLevel: string): Promise<Seeded> {
  const ownerId = randomUUID()
  const workspaceId = randomUUID()
  const agentId = randomUUID()
  const capabilityId = randomUUID()

  await testDb.db.insert(schema.user).values({
    id: ownerId,
    email: `${ownerId}@example.com`,
    name: 'Owner',
  })
  await testDb.db.insert(schema.organization).values({
    id: workspaceId,
    name: 'Executor gate workspace',
    slug: `executor-gate-${workspaceId}`,
  })
  await testDb.db.insert(schema.member).values({
    organizationId: workspaceId,
    userId: ownerId,
    role: 'owner',
  })
  await testDb.db.insert(schema.agent).values({
    id: agentId,
    workspaceId,
    ownerUserId: ownerId,
    name: 'Garden',
    isDefault: true,
  })
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'gmail',
    name: 'gmail.users.messages.list',
    riskClass: 'read',
  })
  await testDb.db.insert(schema.permissionGrant).values({
    id: randomUUID(),
    agentId,
    capabilityId,
    trustLevel,
    grantedBy: ownerId,
  })

  return { ownerId, workspaceId, agentId, capabilityId }
}

async function cleanupSeeded(seeded: Seeded) {
  await testDb.db
    .delete(schema.permissionRequest)
    .where(eq(schema.permissionRequest.agentId, seeded.agentId))
  await testDb.db
    .delete(schema.inboxItem)
    .where(eq(schema.inboxItem.workspaceId, seeded.workspaceId))
  await testDb.db
    .delete(schema.connectionGrant)
    .where(eq(schema.connectionGrant.agentId, seeded.agentId))
  await testDb.db
    .delete(schema.permissionGrant)
    .where(eq(schema.permissionGrant.agentId, seeded.agentId))
  await testDb.db
    .delete(schema.capability)
    .where(
      inArray(schema.capability.connectorType, [
        'gmail',
        'google-calendar',
        'custom_crm',
        'executor',
      ]),
    )
  await testDb.db
    .delete(schema.agent)
    .where(eq(schema.agent.id, seeded.agentId))
  await testDb.db
    .delete(schema.member)
    .where(eq(schema.member.userId, seeded.ownerId))
  await testDb.db
    .delete(schema.organization)
    .where(eq(schema.organization.id, seeded.workspaceId))
  await testDb.db.delete(schema.user).where(eq(schema.user.id, seeded.ownerId))
}

function makeController(seeded: Seeded) {
  const identity: ThreadRuntimeIdentity = {
    threadId: randomUUID(),
    workspaceId: seeded.workspaceId,
    userId: randomUUID(),
    agentId: seeded.agentId,
  }

  const host = {
    name: 'executor-gate-probe',
    env: {
      HYPERDRIVE: { connectionString: testDb.databaseUrl },
    },
    ctx: {
      storage: {
        sql: {},
      },
    },
    mcp: {
      getAITools: () => ({}) as ToolSet,
      listTools: () => [
        {
          name: EXECUTOR_TOOL,
          serverId: 'executor',
          description: 'Run code against connected integrations.',
          inputSchema: {},
        },
      ],
      listServers: () => [{ id: 'executor' }],
      discoverIfConnected: async () => ({ success: true }),
    },
    removeMcpServer: async () => {},
    resolveRuntimeIdentity: async () => Result.ok(identity),
  } as unknown as McpHost

  return new RuntimeMcpController(host)
}

async function needsApprovalForExecute(
  controller: RuntimeMcpController,
  code: string,
  toolCallId: string,
  shouldAutoApprove?: (input: {
    connectorId: string
    toolName: string
    riskClass: string
  }) => boolean,
): Promise<boolean> {
  const rawToolKey = buildMcpAiToolKey('executor', EXECUTOR_TOOL)
  const rawTools = {
    [rawToolKey]: {
      name: EXECUTOR_TOOL,
      description: 'probe executor tool',
      inputSchema: {},
    },
  } as unknown as ToolSet

  const wrapped = controller.wrapGetAITools(
    () => rawTools,
    undefined,
    shouldAutoApprove ? { shouldAutoApprove } : undefined,
  )
  const tool = wrapped[rawToolKey] as unknown as {
    needsApproval?: (
      input: unknown,
      options: { toolCallId: string; messages: unknown[] },
    ) => Promise<boolean>
  }

  expect(tool?.needsApproval).toBeDefined()

  return await tool.needsApproval!({ code }, { toolCallId, messages: [] })
}

describe('executor tool approval gate (integration)', () => {
  /** Uses @garden/db/testing so missing Postgres fails setup instead of skipping checks. */
  beforeAll(async () => {
    testDb = await startTestDb()
    dbFactory.getPooledDb.mockImplementation((connectionString) => {
      if (connectionString !== testDb.databaseUrl) {
        throw new Error('Expected the suite-owned database connection')
      }
      return testDb.db
    })
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('asks when codemode touches an ask-granted executor tool', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      const toolCallId = `call-${randomUUID()}`
      const result = await needsApprovalForExecute(
        controller,
        GMAIL_LIST_CODE,
        toolCallId,
      )
      expect(result).toBe(true)

      const requests = await testDb.db
        .select({ id: schema.permissionRequest.id })
        .from(schema.permissionRequest)
        .where(
          and(
            eq(schema.permissionRequest.agentId, seeded.agentId),
            eq(schema.permissionRequest.capabilityId, seeded.capabilityId),
            eq(schema.permissionRequest.toolCallId, toolCallId),
          ),
        )
      expect(requests).toHaveLength(1)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('asks again when a risk rise expired the approval for this tool call', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      const toolCallId = `call-${randomUUID()}`
      expect(
        await needsApprovalForExecute(controller, GMAIL_LIST_CODE, toolCallId),
      ).toBe(true)

      const [request] = await testDb.db
        .select({ id: schema.permissionRequest.id })
        .from(schema.permissionRequest)
        .where(eq(schema.permissionRequest.toolCallId, toolCallId))
      if (!request) throw new Error('Expected a pending permission request')

      await testDb.db
        .update(schema.permissionRequest)
        .set({
          status: 'approved',
          resolvedAt: new Date(),
          expiresAt: new Date(Date.now() - 1000),
        })
        .where(eq(schema.permissionRequest.id, request.id))

      expect(
        await needsApprovalForExecute(controller, GMAIL_LIST_CODE, toolCallId),
      ).toBe(true)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('allows a retried tool call while its approval has not expired', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      const toolCallId = `call-${randomUUID()}`
      expect(
        await needsApprovalForExecute(controller, GMAIL_LIST_CODE, toolCallId),
      ).toBe(true)

      const [request] = await testDb.db
        .select({ id: schema.permissionRequest.id })
        .from(schema.permissionRequest)
        .where(eq(schema.permissionRequest.toolCallId, toolCallId))
      if (!request) throw new Error('Expected a pending permission request')

      await testDb.db
        .update(schema.permissionRequest)
        .set({
          status: 'approved',
          resolvedAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        })
        .where(eq(schema.permissionRequest.id, request.id))

      expect(
        await needsApprovalForExecute(controller, GMAIL_LIST_CODE, toolCallId),
      ).toBe(false)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('allows codemode touching an allow-granted executor tool', async () => {
    const seeded = await seedBase('allow')
    try {
      const controller = makeController(seeded)
      const result = await needsApprovalForExecute(
        controller,
        GMAIL_LIST_CODE,
        `call-${randomUUID()}`,
      )
      expect(result).toBe(false)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('honours an allow grant when sync raised a flagged read tool to write', async () => {
    const seeded = await seedBase('allow')
    try {
      await testDb.db
        .update(schema.capability)
        .set({ riskClass: 'write' })
        .where(eq(schema.capability.id, seeded.capabilityId))
      expect(
        await needsApprovalForExecute(
          makeController(seeded),
          GMAIL_LIST_CODE,
          `call-${randomUUID()}`,
        ),
      ).toBe(false)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('requires approval for unmapped integrations and records the fallback request', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      const toolCallId = `call-${randomUUID()}`
      const result = await needsApprovalForExecute(
        controller,
        UNKNOWN_CODE,
        toolCallId,
      )
      // Unregistered Executor slugs must require approval — no tool runs silently.
      expect(result).toBe(true)

      const [capability] = await testDb.db
        .select({
          id: schema.capability.id,
          riskClass: schema.capability.riskClass,
        })
        .from(schema.capability)
        .where(
          and(
            eq(schema.capability.connectorType, 'executor'),
            eq(schema.capability.name, 'unclassified_tool'),
          ),
        )
      expect(capability?.riskClass).toBe('destructive')
      expect(capability?.id).toBeDefined()

      const privateCapabilityRows = await testDb.db
        .select({ id: schema.capability.id })
        .from(schema.capability)
        .where(
          and(
            eq(schema.capability.connectorType, 'custom_crm'),
            eq(schema.capability.name, 'get_record'),
          ),
        )
      expect(privateCapabilityRows).toEqual([])

      const requests = await testDb.db
        .select({
          id: schema.permissionRequest.id,
          capabilityId: schema.permissionRequest.capabilityId,
          context: schema.permissionRequest.context,
        })
        .from(schema.permissionRequest)
        .where(
          and(
            eq(schema.permissionRequest.agentId, seeded.agentId),
            eq(schema.permissionRequest.toolCallId, toolCallId),
          ),
        )
      expect(requests).toHaveLength(1)
      expect(requests[0]?.capabilityId).toBe(capability?.id)
      expect(requests[0]?.context).toContain('custom_crm.get_record')
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('asks and persists a destructive fallback when a connector tool has no capability row yet', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      const toolCallId = `call-${randomUUID()}`
      const result = await needsApprovalForExecute(
        controller,
        UNLISTED_CODE,
        toolCallId,
      )
      expect(result).toBe(true)

      const [capability] = await testDb.db
        .select({
          id: schema.capability.id,
          riskClass: schema.capability.riskClass,
        })
        .from(schema.capability)
        .where(
          and(
            eq(schema.capability.connectorType, 'gmail'),
            eq(schema.capability.name, UNLISTED_TOOL),
          ),
        )
      expect(capability?.riskClass).toBe('destructive')

      const requests = await testDb.db
        .select({
          id: schema.permissionRequest.id,
          capabilityId: schema.permissionRequest.capabilityId,
        })
        .from(schema.permissionRequest)
        .where(
          and(
            eq(schema.permissionRequest.agentId, seeded.agentId),
            eq(schema.permissionRequest.toolCallId, toolCallId),
          ),
        )
      expect(requests).toHaveLength(1)
      expect(requests[0]?.capabilityId).toBe(capability?.id)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('asks for a tool recorded at call time even when auto-approval and a connection grant would allow it', async () => {
    const seeded = await seedBase('ask')
    try {
      // The agent has a looser connection grant plus destructive auto-approval.
      // Neither may clear a tool the gate had to classify itself.
      await testDb.db.insert(schema.connectionGrant).values({
        id: randomUUID(),
        agentId: seeded.agentId,
        connectorId: 'gmail',
        trustLevel: 'allow',
        grantedBy: seeded.ownerId,
      })
      const controller = makeController(seeded)
      const result = await needsApprovalForExecute(
        controller,
        UNLISTED_CODE,
        `call-${randomUUID()}`,
        () => true,
      )
      expect(result).toBe(true)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('runs a listed read that sync has not recorded yet, and records it as a read', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      const code =
        'await tools.google_calendar.user.main.calendar.events.list({})'
      for (const toolCallId of ['first', 'second']) {
        expect(
          await needsApprovalForExecute(
            controller,
            code,
            `${toolCallId}-${randomUUID()}`,
          ),
          toolCallId,
        ).toBe(false)
      }
      const rows = await testDb.db
        .select({ riskClass: schema.capability.riskClass })
        .from(schema.capability)
        .where(eq(schema.capability.connectorType, 'google-calendar'))
      expect(rows).toEqual([{ riskClass: 'read' }])
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('asks for a listed write that sync has not recorded yet', async () => {
    const seeded = await seedBase('ask')
    try {
      expect(
        await needsApprovalForExecute(
          makeController(seeded),
          'await tools.google_calendar.user.main.calendar.events.insert({})',
          `call-${randomUUID()}`,
          () => true,
        ),
      ).toBe(true)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it.each([
    { riskClass: 'destructive', trustLevel: 'auto', asks: false },
    { riskClass: 'destructive', trustLevel: 'allow', asks: false },
    { riskClass: 'destructive', trustLevel: 'ask', asks: true },
    // A row from before sync stored unlisted tools as destructive. Its loose
    // grant was a default, not a person's choice.
    { riskClass: 'read', trustLevel: 'auto', asks: true },
  ])(
    'unlisted $riskClass tool with an $trustLevel grant asks: $asks',
    async ({ riskClass, trustLevel, asks }) => {
      const seeded = await seedBase(trustLevel)
      try {
        await testDb.db
          .update(schema.capability)
          .set({ name: UNLISTED_TOOL, riskClass })
          .where(eq(schema.capability.id, seeded.capabilityId))
        expect(
          await needsApprovalForExecute(
            makeController(seeded),
            UNLISTED_CODE,
            `call-${randomUUID()}`,
          ),
        ).toBe(asks)
      } finally {
        await cleanupSeeded(seeded)
      }
    },
  )

  it('names every unclassified tool in the one request that covers them', async () => {
    const seeded = await seedBase('ask')
    try {
      const toolCallId = `call-${randomUUID()}`
      // Long enough that the Inbox preview limit would hide the last name.
      const reads = Array.from({ length: 12 }, (_, i) => `get_record_${i}`)
      const code = [
        ...reads.map((name) => `await tools.custom_crm.user.main.${name}({})`),
        'await tools.executor.coreTools.connections.remove({})',
        'await tools.custom_crm.user.main.delete_all({})',
      ].join('\n')
      expect(
        await needsApprovalForExecute(makeController(seeded), code, toolCallId),
      ).toBe(true)

      const requests = await testDb.db
        .select({
          id: schema.permissionRequest.id,
          context: schema.permissionRequest.context,
        })
        .from(schema.permissionRequest)
        .where(eq(schema.permissionRequest.toolCallId, toolCallId))
      expect(requests).toHaveLength(1)
      const names = [
        'executor.coreTools.connections.remove',
        ...reads.map((name) => `custom_crm.${name}`),
        'custom_crm.delete_all',
      ]
      expect(requests[0]?.context).toBe(names.join(', '))

      const [card] = await testDb.db
        .select({ body: schema.inboxItem.body })
        .from(schema.inboxItem)
        .where(eq(schema.inboxItem.itemKey, `approval:${requests[0]?.id}`))
      expect(card?.body).toBe(names.join(', '))
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('does not ask for discovery or for a tool path inside a string', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      for (const code of [
        'return await tools.executor.coreTools.connections.list({})',
        'return await tools.search({ query: "gmail" })',
        `const note = '${UNLISTED_CODE}'; return note`,
      ]) {
        expect(
          await needsApprovalForExecute(
            controller,
            code,
            `call-${randomUUID()}`,
          ),
          code,
        ).toBe(false)
      }
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('keeps an unregistered tool pending on repeated calls', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      const toolCallId = `call-${randomUUID()}`
      const auto = () => true
      expect(
        await needsApprovalForExecute(
          controller,
          UNKNOWN_CODE,
          toolCallId,
          auto,
        ),
      ).toBe(true)
      expect(
        await needsApprovalForExecute(
          controller,
          UNKNOWN_CODE,
          toolCallId,
          auto,
        ),
      ).toBe(true)
      const rows = await testDb.db
        .select({ status: schema.permissionRequest.status })
        .from(schema.permissionRequest)
        .where(eq(schema.permissionRequest.toolCallId, toolCallId))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe('pending')
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('asks for Executor system tools and records the request', async () => {
    const seeded = await seedBase('ask')
    try {
      const controller = makeController(seeded)
      const toolCallId = `call-${randomUUID()}`
      const result = await needsApprovalForExecute(
        controller,
        'await tools.executor.coreTools.connections.remove({})',
        toolCallId,
      )
      expect(result).toBe(true)

      const [capability] = await testDb.db
        .select({
          id: schema.capability.id,
          riskClass: schema.capability.riskClass,
        })
        .from(schema.capability)
        .where(
          and(
            eq(schema.capability.connectorType, 'executor'),
            eq(schema.capability.name, 'unclassified_tool'),
          ),
        )
      expect(capability?.riskClass).toBe('destructive')

      const requests = await testDb.db
        .select({
          id: schema.permissionRequest.id,
          capabilityId: schema.permissionRequest.capabilityId,
        })
        .from(schema.permissionRequest)
        .where(
          and(
            eq(schema.permissionRequest.agentId, seeded.agentId),
            eq(schema.permissionRequest.toolCallId, toolCallId),
          ),
        )
      expect(requests).toHaveLength(1)
      expect(requests[0]?.capabilityId).toBe(capability?.id)
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  // The card could name only the read, so Executor refuses the send instead.
  it('does not ask about a send the code hides', async () => {
    const seeded = await seedBase('allow')
    try {
      const code = [
        GMAIL_LIST_CODE,
        'await tools["google_gmail"]["user"]["gmail"].gmail.users.messages.send({})',
      ].join('\n')
      const result = await needsApprovalForExecute(
        makeController(seeded),
        code,
        `call-${randomUUID()}`,
      )
      expect(result).toBe(false)
      expect(executorCallAuthority({ code })).toEqual({
        paths: ['google_gmail.user.gmail.gmail.users.messages.list'],
      })
    } finally {
      await cleanupSeeded(seeded)
    }
  })

  it('control: a read tool with an allow grant does not ask', async () => {
    const seeded = await seedBase('allow')
    try {
      const controller = makeController(seeded)
      const result = await needsApprovalForExecute(
        controller,
        GMAIL_LIST_CODE,
        `call-${randomUUID()}`,
      )
      expect(result).toBe(false)
    } finally {
      await cleanupSeeded(seeded)
    }
  })
})
