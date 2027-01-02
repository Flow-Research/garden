import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import type * as AgentQueries from '@/lib/server/queries/agents'
import { Route } from './$id'
import {
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedWorkspace,
} from '../teams/-fixtures'

const mocks = vi.hoisted(() => ({
  refreshPromptConfig: vi.fn(),
  listThreadIds: vi.fn(),
  updateAgent: vi.fn(),
}))

vi.mock('@/lib/server/chat-agents', () => ({
  refreshChatThreadPromptConfig: mocks.refreshPromptConfig,
}))

vi.mock('@/lib/server/queries/agents', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentQueries>()),
  listChatThreadIdsForAgent: mocks.listThreadIds,
  updateAgentById: mocks.updateAgent,
}))

describe('agent update and its thread prompt refresh (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  beforeEach(async () => {
    const queries = await vi.importActual<typeof AgentQueries>(
      '@/lib/server/queries/agents',
    )
    mocks.refreshPromptConfig.mockReset()
    mocks.listThreadIds
      .mockReset()
      .mockImplementation(queries.listChatThreadIdsForAgent)
    mocks.updateAgent.mockReset().mockImplementation(queries.updateAgentById)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function seedAgent(input: {
    hostName: string | null
    withThread: boolean
  }) {
    const workspace = await seedWorkspace(testDb)
    const agentId = workspace.activeAgentId
    await testDb.db
      .update(schema.agent)
      .set({ hostName: input.hostName, instructions: 'Before instructions' })
      .where(eq(schema.agent.id, agentId))
    if (input.withThread) {
      const threadId = randomUUID()
      await testDb.db.insert(schema.chatThread).values({
        id: threadId,
        workspaceId: workspace.workspaceId,
        ownerUserId: workspace.ownerId,
        agentId,
        runtimeKey: threadId,
        title: 'Existing chat',
      })
    }
    return { ...workspace, agentId }
  }

  function putInstructions(agent: Awaited<ReturnType<typeof seedAgent>>) {
    const request = jsonRequest(
      `https://garden.test/api/agents/${agent.agentId}`,
      agent.workspaceId,
      'PUT',
      { instructions: 'Updated instructions' },
    )
    return handlerFor(
      Route,
      'PUT',
    )(
      invocation(
        makeContext({
          testDb,
          userId: agent.ownerId,
          role: 'owner',
          request,
        }),
        request,
        { id: agent.agentId },
        '/api/agents/$id',
      ),
    )
  }

  async function storedInstructions(agentId: string) {
    const [row] = await testDb.db
      .select({ instructions: schema.agent.instructions })
      .from(schema.agent)
      .where(eq(schema.agent.id, agentId))
    return row?.instructions
  }

  it('returns the committed update when the thread lookup rejects', async () => {
    const agent = await seedAgent({
      hostName: `agent-host-${randomUUID()}`,
      withThread: true,
    })
    mocks.listThreadIds.mockRejectedValue(new Error('Thread lookup failed'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const response = await putInstructions(agent)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      id: agent.agentId,
      instructions: 'Updated instructions',
    })
    await expect(storedInstructions(agent.agentId)).resolves.toBe(
      'Updated instructions',
    )
    expect(mocks.refreshPromptConfig).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        event: 'agent.update.thread_lookup_failed',
        agentId: agent.agentId,
        errorCause: expect.objectContaining({
          errorMessage: 'Thread lookup failed',
        }),
      }),
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain(
      'Updated instructions',
    )
  })

  it.each([
    { name: 'an agent without a host', hostName: null, lookups: 0 },
    { name: 'an agent without threads', hostName: 'agent-host', lookups: 1 },
  ])('updates $name without a warning', async ({ hostName, lookups }) => {
    const agent = await seedAgent({
      hostName: hostName && `${hostName}-${randomUUID()}`,
      withThread: hostName === null,
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const response = await putInstructions(agent)

    expect(response.status).toBe(200)
    expect(mocks.listThreadIds).toHaveBeenCalledTimes(lookups)
    expect(mocks.refreshPromptConfig).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('does not report success or look up threads when the write fails', async () => {
    const agent = await seedAgent({
      hostName: `agent-host-${randomUUID()}`,
      withThread: true,
    })
    mocks.updateAgent.mockRejectedValue(new Error('Agent write failed'))

    await expect(putInstructions(agent)).rejects.toThrow('Agent write failed')

    await expect(storedInstructions(agent.agentId)).resolves.toBe(
      'Before instructions',
    )
    expect(mocks.listThreadIds).not.toHaveBeenCalled()
    expect(mocks.refreshPromptConfig).not.toHaveBeenCalled()
  })

  it('returns the committed update when a thread prompt refresh rejects', async () => {
    const workspace = await seedWorkspace(testDb)
    const hostName = `agent-host-${randomUUID()}`
    await testDb.db
      .update(schema.agent)
      .set({
        hostName,
        roleTitle: 'Before title',
        instructions: 'Before instructions',
      })
      .where(eq(schema.agent.id, workspace.activeAgentId))

    const failedThreadId = randomUUID()
    const refreshedThreadId = randomUUID()
    await testDb.db.insert(schema.chatThread).values([
      {
        id: failedThreadId,
        workspaceId: workspace.workspaceId,
        ownerUserId: workspace.ownerId,
        agentId: workspace.activeAgentId,
        runtimeKey: failedThreadId,
        title: 'Failing refresh',
      },
      {
        id: refreshedThreadId,
        workspaceId: workspace.workspaceId,
        ownerUserId: workspace.ownerId,
        agentId: workspace.activeAgentId,
        runtimeKey: refreshedThreadId,
        title: 'Successful refresh',
      },
    ])

    mocks.refreshPromptConfig.mockImplementation(
      async ({ threadId }: { threadId: string }) => {
        if (threadId === failedThreadId) {
          throw new Error('Agent runtime unavailable')
        }
      },
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const request = jsonRequest(
      `https://garden.test/api/agents/${workspace.activeAgentId}`,
      workspace.workspaceId,
      'PUT',
      {
        name: 'Updated agent',
        description: 'Updated title',
        instructions: 'Updated instructions',
      },
    )
    const response = await handlerFor(
      Route,
      'PUT',
    )(
      invocation(
        makeContext({
          testDb,
          userId: workspace.ownerId,
          role: 'owner',
          request,
        }),
        request,
        { id: workspace.activeAgentId },
        '/api/agents/$id',
      ),
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      id: workspace.activeAgentId,
      name: 'Updated agent',
      description: 'Updated title',
      instructions: 'Updated instructions',
    })

    const [committed] = await testDb.db
      .select({
        name: schema.agent.name,
        roleTitle: schema.agent.roleTitle,
        instructions: schema.agent.instructions,
      })
      .from(schema.agent)
      .where(eq(schema.agent.id, workspace.activeAgentId))
    expect(committed).toEqual({
      name: 'Updated agent',
      roleTitle: 'Updated title',
      instructions: 'Updated instructions',
    })

    expect(mocks.refreshPromptConfig).toHaveBeenCalledTimes(2)
    expect(mocks.refreshPromptConfig).toHaveBeenCalledWith({
      threadId: failedThreadId,
      hostName,
    })
    expect(mocks.refreshPromptConfig).toHaveBeenCalledWith({
      threadId: refreshedThreadId,
      hostName,
    })
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        event: 'agent.update.prompt_refresh_failed',
        agentId: workspace.activeAgentId,
        threadId: failedThreadId,
        errorMessage: 'Agent runtime unavailable',
      }),
    )
  })
})
