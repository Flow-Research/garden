import { randomUUID } from 'node:crypto'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import type { AppRequestContext } from './context'
import { AppRequest } from './effect-context'
import { databaseLayer } from './effect-database'
import { WorkspaceAccess, workspaceAccessLayer } from './workspace-access'

const TEST_DB_HOOK_TIMEOUT_MS = 120_000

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
        throw new Error('WorkspaceAccess.current does not load auth')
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

async function seedWorkspace(testDb: TestDb) {
  const workspaceId = randomUUID()
  await testDb.db.insert(schema.organization).values({
    id: workspaceId,
    name: 'Workspace access test',
    slug: `workspace-access-${workspaceId}`,
  })
  return workspaceId
}

describe('WorkspaceAccess.current (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function setup() {
    const activeWorkspaceId = await seedWorkspace(testDb)
    const foreignWorkspaceId = await seedWorkspace(testDb)
    const userId = randomUUID()
    await testDb.db.insert(schema.user).values({
      id: userId,
      email: `${userId}@example.com`,
      name: 'Workspace member',
    })
    await testDb.db.insert(schema.member).values({
      organizationId: activeWorkspaceId,
      userId,
      role: 'member',
    })
    return { activeWorkspaceId, foreignWorkspaceId, userId }
  }

  function current(context: AppRequestContext) {
    return Effect.flatMap(WorkspaceAccess, (access) => access.current()).pipe(
      Effect.provide(workspaceAccessLayer.pipe(Layer.provide(databaseLayer))),
      Effect.provideService(AppRequest, context),
    )
  }

  it('refuses a named workspace the user does not belong to instead of using the active one', async () => {
    const { activeWorkspaceId, foreignWorkspaceId, userId } = await setup()
    const request = new Request('https://garden.test/api/skills', {
      headers: { 'X-Workspace-ID': foreignWorkspaceId },
    })

    const error = await Effect.runPromise(
      Effect.flip(
        current(makeContext({ testDb, userId, activeWorkspaceId, request })),
      ),
    )

    expect(error._tag).toBe('SkillForbiddenError')
  })

  it('reads workspace_id when the X-Workspace-ID header is blank', async () => {
    const { activeWorkspaceId, foreignWorkspaceId, userId } = await setup()
    const request = new Request(
      `https://garden.test/api/skills?workspace_id=${foreignWorkspaceId}`,
      { headers: { 'X-Workspace-ID': '' } },
    )

    const error = await Effect.runPromise(
      Effect.flip(
        current(makeContext({ testDb, userId, activeWorkspaceId, request })),
      ),
    )

    expect(error._tag).toBe('SkillForbiddenError')
  })

  it('reads workspace_id after a nested question mark in the query', async () => {
    const { activeWorkspaceId, foreignWorkspaceId, userId } = await setup()
    const request = new Request(
      `https://garden.test/api/skills?next=/a?b=1&workspace_id=${foreignWorkspaceId}`,
    )

    const error = await Effect.runPromise(
      Effect.flip(
        current(makeContext({ testDb, userId, activeWorkspaceId, request })),
      ),
    )

    expect(error._tag).toBe('SkillForbiddenError')
  })

  it('uses the active workspace when the request names none', async () => {
    const { activeWorkspaceId, userId } = await setup()
    const request = new Request('https://garden.test/api/skills')

    const workspace = await Effect.runPromise(
      current(makeContext({ testDb, userId, activeWorkspaceId, request })),
    )

    expect(workspace).toEqual({ workspaceId: activeWorkspaceId, userId })
  })
})
