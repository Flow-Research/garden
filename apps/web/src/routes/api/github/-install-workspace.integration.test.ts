import { randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import { eq, inArray } from 'drizzle-orm'
import {
  afterAll,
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
import { invokeRouteHandler } from '@/test/route-handler'
import { Route } from './install'

const TEST_DB_HOOK_TIMEOUT_MS = 120_000

const mocks = vi.hoisted(() => ({
  getGitHubAppInstallation: vi.fn(),
  requireWorkspacePermission: vi.fn(),
}))

vi.mock('@/lib/server/workspace-permissions', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/server/workspace-permissions')>()
  return {
    ...actual,
    requireWorkspacePermission: mocks.requireWorkspacePermission,
  }
})

vi.mock('@garden/connectors/github-app', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@garden/connectors/github-app')>()
  return {
    ...actual,
    getGitHubAppInstallation: mocks.getGitHubAppInstallation,
  }
})

vi.mock('@/lib/server/env', () => ({
  appEnv: {
    BETTER_AUTH_SECRET: 'test-secret',
    GITHUB_APP_ID: '3547700',
    GITHUB_APP_PRIVATE_KEY: 'test-private-key',
    GITHUB_APP_SLUG: 'garden-ai-dev',
  },
}))

function makeContext(args: {
  testDb: TestDb
  userId: string
  activeWorkspaceId: string
  request: Request
}): AppRequestContext {
  return {
    env: {} as AppRequestContext['env'],
    request: args.request,
    db: async () => args.testDb.db,
    close: async () => {},
    auth: {
      getAuth: async () => {
        throw new Error('Workspace permission is mocked in this test')
      },
      getSession: async () =>
        ({
          user: { id: args.userId },
          session: { activeOrganizationId: args.activeWorkspaceId },
        }) as Awaited<ReturnType<AppRequestContext['auth']['getSession']>>,
      getCachedSession: () => undefined,
    },
    waitUntil: () => {},
  }
}

async function seedWorkspaceWithGitHub(testDb: TestDb) {
  const workspaceId = randomUUID()
  await testDb.db.insert(schema.organization).values({
    id: workspaceId,
    name: 'GitHub install workspace',
    slug: `github-install-${workspaceId}`,
  })
  await testDb.db.insert(schema.githubAppInstallation).values({
    workspaceId,
    installationId: `installation-${workspaceId}`,
    accountLogin: 'garden-test',
    status: 'connected',
  })
  return workspaceId
}

async function seedOwner(testDb: TestDb, workspaceId: string) {
  const userId = randomUUID()
  await testDb.db.insert(schema.user).values({
    id: userId,
    email: `${userId}@example.com`,
    name: 'Workspace owner',
  })
  await testDb.db.insert(schema.member).values({
    organizationId: workspaceId,
    userId,
    role: 'owner',
  })
  return userId
}

describe('GitHub install workspace resolution (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getGitHubAppInstallation.mockResolvedValue(Result.ok({}))
    mocks.requireWorkspacePermission.mockResolvedValue(null)
  })

  async function setup() {
    const activeWorkspaceId = await seedWorkspaceWithGitHub(testDb)
    const foreignWorkspaceId = await seedWorkspaceWithGitHub(testDb)
    const userId = await seedOwner(testDb, activeWorkspaceId)
    return { activeWorkspaceId, foreignWorkspaceId, userId }
  }

  async function install(args: {
    userId: string
    activeWorkspaceId: string
    query: string
    headers?: HeadersInit
  }) {
    const request = new Request(
      `https://garden.test/api/github/install?${args.query}`,
      { headers: args.headers },
    )
    return invokeRouteHandler(Route, 'GET', {
      context: makeContext({ testDb, request, ...args }),
      request,
    })
  }

  async function callbackEvents(workspaceIds: string[]) {
    return testDb.db
      .select({ workspaceId: schema.connectorCallbackEvent.workspaceId })
      .from(schema.connectorCallbackEvent)
      .where(inArray(schema.connectorCallbackEvent.workspaceId, workspaceIds))
  }

  it('refuses a named workspace the user does not belong to instead of using the active one', async () => {
    const { activeWorkspaceId, foreignWorkspaceId, userId } = await setup()

    const response = await install({
      userId,
      activeWorkspaceId,
      query: `connector_flow=flow-id&workspace_id=${foreignWorkspaceId}`,
    })

    expect(response.status).toBe(403)
    expect(
      await callbackEvents([activeWorkspaceId, foreignWorkspaceId]),
    ).toEqual([])
    const installations = await testDb.db
      .select({
        workspaceId: schema.githubAppInstallation.workspaceId,
        status: schema.githubAppInstallation.status,
      })
      .from(schema.githubAppInstallation)
      .where(
        inArray(schema.githubAppInstallation.workspaceId, [
          activeWorkspaceId,
          foreignWorkspaceId,
        ]),
      )
    expect(installations).toHaveLength(2)
    expect(installations.every((row) => row.status === 'connected')).toBe(true)
    expect(mocks.getGitHubAppInstallation).not.toHaveBeenCalled()
  })

  it('reads workspace_id when the X-Workspace-ID header is blank', async () => {
    const { activeWorkspaceId, foreignWorkspaceId, userId } = await setup()

    const response = await install({
      userId,
      activeWorkspaceId,
      query: `connector_flow=flow-id&workspace_id=${foreignWorkspaceId}`,
      headers: { 'X-Workspace-ID': '' },
    })

    expect(response.status).toBe(403)
    expect(
      await callbackEvents([activeWorkspaceId, foreignWorkspaceId]),
    ).toEqual([])
  })

  it('uses the active workspace when the request names none', async () => {
    const { activeWorkspaceId, foreignWorkspaceId, userId } = await setup()

    const response = await install({
      userId,
      activeWorkspaceId,
      query: 'connector_flow=flow-id',
    })

    expect(response.status).toBe(302)
    expect(
      new URL(response.headers.get('location') ?? '').searchParams.get(
        'workspace_id',
      ),
    ).toBe(activeWorkspaceId)
    expect(
      await callbackEvents([activeWorkspaceId, foreignWorkspaceId]),
    ).toEqual([{ workspaceId: activeWorkspaceId }])
    const [activeInstall] = await testDb.db
      .select({ status: schema.githubAppInstallation.status })
      .from(schema.githubAppInstallation)
      .where(eq(schema.githubAppInstallation.workspaceId, activeWorkspaceId))
    expect(activeInstall?.status).toBe('connected')
  })
})
