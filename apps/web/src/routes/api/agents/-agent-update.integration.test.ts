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
}))

vi.mock('@/lib/server/chat-agents', () => ({
  refreshChatThreadPromptConfig: mocks.refreshPromptConfig,
}))

describe('agent update with thread prompt refresh failure (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  beforeEach(() => {
    mocks.refreshPromptConfig.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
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
