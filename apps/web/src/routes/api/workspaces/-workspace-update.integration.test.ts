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
import type { AppRequestContext } from '@/lib/server/context'
import type * as ThreadHostQueries from '@/lib/server/queries/workspaces/chat-thread-hosts'
import { Route } from './$id'
import {
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedWorkspace,
  TEST_DB_HOOK_TIMEOUT_MS,
  type WorkspaceFixture,
} from '../teams/-fixtures'

const mocks = vi.hoisted(() => ({
  refreshPromptConfig: vi.fn(),
  listThreadHosts: vi.fn(),
}))

vi.mock('@/lib/server/chat-agents', () => ({
  refreshChatThreadPromptConfig: mocks.refreshPromptConfig,
}))

vi.mock('@/lib/server/queries/workspaces/chat-thread-hosts', () => ({
  listWorkspaceChatThreadHosts: mocks.listThreadHosts,
}))

const NEW_CONTEXT = 'Updated shared context'

describe('workspace update and its thread prompt refresh (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  beforeEach(async () => {
    const queries = await vi.importActual<typeof ThreadHostQueries>(
      '@/lib/server/queries/workspaces/chat-thread-hosts',
    )
    mocks.refreshPromptConfig.mockReset()
    mocks.listThreadHosts
      .mockReset()
      .mockImplementation(queries.listWorkspaceChatThreadHosts)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function readOrganization(workspaceId: string) {
    const [organization] = await testDb.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, workspaceId))
    return organization ?? null
  }

  /** Better Auth's organization calls, backed by the test database. */
  const organizationApi = {
    updateOrganization: vi.fn(
      async (input: {
        body: { organizationId: string; data: Record<string, unknown> }
      }) => {
        await testDb.db
          .update(schema.organization)
          .set(input.body.data)
          .where(eq(schema.organization.id, input.body.organizationId))
      },
    ),
    getFullOrganization: vi.fn(
      async (input: { query: { organizationId: string } }) => {
        const { organizationId } = input.query
        const organization = await readOrganization(organizationId)
        if (!organization) return null
        const members = await testDb.db
          .select()
          .from(schema.member)
          .where(eq(schema.member.organizationId, organizationId))
        return { ...organization, members }
      },
    ),
  }

  function patchContext(
    workspace: Pick<WorkspaceFixture, 'workspaceId' | 'adminId'>,
    overrides: Partial<Pick<AppRequestContext, 'db'>> = {},
  ) {
    const request = jsonRequest(
      `https://garden.test/api/workspaces/${workspace.workspaceId}`,
      workspace.workspaceId,
      'PATCH',
      { context: NEW_CONTEXT },
    )
    const context = makeContext({
      testDb,
      userId: workspace.adminId,
      role: 'admin',
      request,
      authApi: organizationApi,
    })
    return handlerFor(
      Route,
      'PATCH',
    )(
      invocation(
        { ...context, ...overrides },
        request,
        { id: workspace.workspaceId },
        '/api/workspaces/$id',
      ),
    )
  }

  async function insertThread(workspace: WorkspaceFixture, agentId: string) {
    const threadId = randomUUID()
    await testDb.db.insert(schema.chatThread).values({
      id: threadId,
      workspaceId: workspace.workspaceId,
      ownerUserId: workspace.ownerId,
      agentId,
      runtimeKey: threadId,
      title: 'Existing chat',
    })
    return threadId
  }

  /** One thread without a host, inserted first, then two with a host. */
  async function seedThreads() {
    const workspace = await seedWorkspace(testDb)
    const hostName = `agent-host-${randomUUID()}`
    await testDb.db
      .update(schema.agent)
      .set({ hostName })
      .where(eq(schema.agent.id, workspace.activeAgentId))
    await insertThread(workspace, workspace.archivedAgentId)
    const first = await insertThread(workspace, workspace.activeAgentId)
    const second = await insertThread(workspace, workspace.activeAgentId)
    return { ...workspace, hostName, first, second }
  }

  async function expectSaved(response: Response, workspaceId: string) {
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      id: workspaceId,
      context: NEW_CONTEXT,
      role: 'admin',
    })
    expect((await readOrganization(workspaceId))?.context).toBe(NEW_CONTEXT)
  }

  function spyOnWarnings() {
    return vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  }

  it('refreshes each thread that has a host, in this workspace only', async () => {
    const workspace = await seedThreads()
    await seedThreads()
    const warn = spyOnWarnings()

    await expectSaved(await patchContext(workspace), workspace.workspaceId)

    const { hostName, first, second } = workspace
    expect(mocks.refreshPromptConfig).toHaveBeenCalledTimes(2)
    expect(mocks.refreshPromptConfig).toHaveBeenCalledWith({
      threadId: first,
      hostName,
    })
    expect(mocks.refreshPromptConfig).toHaveBeenCalledWith({
      threadId: second,
      hostName,
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it('succeeds without a warning when the workspace has no threads', async () => {
    const workspace = await seedWorkspace(testDb)
    const warn = spyOnWarnings()

    await expectSaved(await patchContext(workspace), workspace.workspaceId)

    expect(mocks.refreshPromptConfig).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(['thread query', 'database handle'])(
    'returns the saved workspace when the %s fails',
    async (failure) => {
      const workspace = await seedThreads()
      const reject = async () => {
        throw new Error('Lookup unavailable')
      }
      if (failure === 'thread query') {
        mocks.listThreadHosts.mockImplementation(reject)
      }
      const warn = spyOnWarnings()

      const response = await patchContext(
        workspace,
        failure === 'database handle' ? { db: reject } : {},
      )

      await expectSaved(response, workspace.workspaceId)
      expect(mocks.refreshPromptConfig).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'workspace.update.thread_lookup_failed',
          workspaceId: workspace.workspaceId,
          errorCause: expect.objectContaining({
            errorMessage: 'Lookup unavailable',
          }),
        }),
      )
      expect(JSON.stringify(warn.mock.calls)).not.toContain(NEW_CONTEXT)
    },
  )

  it.each([
    { name: 'one refresh fails', failures: ['second'] as const },
    { name: 'every refresh fails', failures: ['first', 'second'] as const },
  ])('returns the saved workspace when $name', async ({ failures }) => {
    const workspace = await seedThreads()
    const failedIds: string[] = failures.map((key) => workspace[key])
    mocks.refreshPromptConfig.mockImplementation(
      async ({ threadId }: { threadId: string }) => {
        if (failedIds.includes(threadId)) {
          throw new Error('Agent runtime unavailable')
        }
      },
    )
    const warn = spyOnWarnings()

    await expectSaved(await patchContext(workspace), workspace.workspaceId)

    expect(mocks.refreshPromptConfig).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(failedIds.length)
    for (const threadId of failedIds) {
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'workspace.update.prompt_refresh_failed',
          workspaceId: workspace.workspaceId,
          threadId,
          errorCause: expect.objectContaining({
            errorMessage: 'Agent runtime unavailable',
          }),
        }),
      )
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain(NEW_CONTEXT)
  })

  it('keeps write errors and the missing-workspace 404', async () => {
    const workspace = await seedThreads()
    organizationApi.updateOrganization.mockRejectedValueOnce(
      new Error('Workspace write failed'),
    )

    await expect(patchContext(workspace)).rejects.toThrow(
      'Workspace write failed',
    )
    expect((await readOrganization(workspace.workspaceId))?.context).not.toBe(
      NEW_CONTEXT,
    )

    const missing = await patchContext({
      workspaceId: randomUUID(),
      adminId: workspace.adminId,
    })
    expect(missing.status).toBe(404)
    expect(mocks.listThreadHosts).not.toHaveBeenCalled()
    expect(mocks.refreshPromptConfig).not.toHaveBeenCalled()
  })
})
