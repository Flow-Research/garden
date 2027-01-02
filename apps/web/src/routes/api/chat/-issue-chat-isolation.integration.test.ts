import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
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
import { requireChatFacetAccess } from '@/lib/server/agent-do-router'
import type * as serverDb from '@/lib/server/db'
import type { AppEnv } from '@/lib/server/env'
import {
  TEST_DB_HOOK_TIMEOUT_MS,
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamIssue,
  seedWorkspace,
} from '../teams/-fixtures'
import { Route as ThreadsRoute } from './threads'
import { Route as ThreadRoute } from './threads/$id'

let testDb: TestDb
const runtime = vi.hoisted(() => ({
  deleteThread: vi.fn(async () => ({ ok: true })),
}))

vi.mock('@/lib/server/env', () => ({ appEnv: {} }))
vi.mock('@/lib/server/db', async (importOriginal) => ({
  ...(await importOriginal<typeof serverDb>()),
  getDb: async () => testDb.db,
}))
vi.mock('@/lib/posthog-server', () => ({ capturePostHogEvent: vi.fn() }))
// Workers RPC and R2 are outside this route and SQL proof.
vi.mock('@garden/agent-runtime', () => ({}))
vi.mock('@/lib/server/builtin-skills', () => ({ seedBuiltinSkills: vi.fn() }))
vi.mock('agents', () => ({ getAgentByName: async () => runtime }))

type ThreadBody = {
  id: string
  agentId: string
  ownerUserId: string
  runtime_key: string
}

describe('issue chats of different members', () => {
  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => await testDb?.cleanup())

  beforeEach(() => vi.clearAllMocks())

  async function seed() {
    const fixture = await seedWorkspace(testDb)
    const issueId = await seedTeamIssue(testDb, {
      workspaceId: fixture.workspaceId,
      teamId: null,
      number: 1,
      createdBy: fixture.ownerId,
    })
    return { ...fixture, issueId }
  }
  type Scenario = Awaited<ReturnType<typeof seed>>

  function call(
    scenario: Scenario,
    userId: string,
    target:
      | { method: 'POST'; body: Record<string, unknown> }
      | { method: 'DELETE'; id: string },
  ) {
    const path =
      target.method === 'POST'
        ? '/api/chat/threads'
        : `/api/chat/threads/${target.id}`
    const request = jsonRequest(
      `https://garden.test${path}`,
      scenario.workspaceId,
      target.method,
      target.method === 'POST' ? target.body : undefined,
    )
    const context = makeContext({ testDb, userId, role: 'member', request })
    return handlerFor(
      target.method === 'POST' ? ThreadsRoute : ThreadRoute,
      target.method,
    )(
      invocation(
        context,
        request,
        target.method === 'DELETE' ? { id: target.id } : {},
        path,
      ),
    )
  }

  async function openIssueChat(scenario: Scenario, userId: string) {
    const response = await call(scenario, userId, {
      method: 'POST',
      body: {
        primary_issue_id: scenario.issueId,
        agent_id: scenario.activeAgentId,
        title: 'Issue chat',
      },
    })
    expect(response.status).toBe(201)
    return (await response.json()) as ThreadBody
  }

  async function canConnect(scenario: Scenario, userId: string, name: string) {
    const access = await requireChatFacetAccess(
      {} as AppEnv,
      { agentId: scenario.activeAgentId, workspaceId: scenario.workspaceId },
      name,
      { user: { id: userId } },
    )
    return access.isOk()
  }

  it('gives each member a runtime only they can reach', async () => {
    const scenario = await seed()
    const { memberId, otherId, issueId } = scenario
    const mine = await openIssueChat(scenario, memberId)
    const theirs = await openIssueChat(scenario, otherId)

    expect(mine.agentId).toBe(theirs.agentId)
    expect(mine.runtime_key).toBe(mine.id)
    expect(theirs.runtime_key).toBe(theirs.id)
    expect(new Set([mine.id, theirs.id, issueId]).size).toBe(3)

    async function expectSeparateAccess() {
      expect(await canConnect(scenario, memberId, mine.runtime_key)).toBe(true)
      expect(await canConnect(scenario, otherId, theirs.runtime_key)).toBe(true)
      expect(await canConnect(scenario, memberId, theirs.runtime_key)).toBe(
        false,
      )
      expect(await canConnect(scenario, otherId, mine.runtime_key)).toBe(false)
      expect(await canConnect(scenario, memberId, issueId)).toBe(false)
      expect(await canConnect(scenario, otherId, issueId)).toBe(false)
    }
    await expectSeparateAccess()

    // An update moves the row, which used to change which owner was checked.
    await testDb.db
      .update(schema.chatThread)
      .set({ title: 'Renamed' })
      .where(eq(schema.chatThread.id, mine.id))
    await expectSeparateAccess()
  })

  it('reopens the same chat for the same member, including an archived one', async () => {
    const scenario = await seed()
    const first = await openIssueChat(scenario, scenario.memberId)
    await testDb.db
      .update(schema.chatThread)
      .set({ archivedAt: new Date() })
      .where(eq(schema.chatThread.id, first.id))

    const second = await openIssueChat(scenario, scenario.memberId)

    expect(second).toMatchObject({
      id: first.id,
      runtime_key: first.id,
      archivedAt: null,
    })
    expect(
      await testDb.db.$count(
        schema.chatThread,
        eq(schema.chatThread.primaryIssueId, scenario.issueId),
      ),
    ).toBe(1)
  })

  it('keeps a chat with its agent when the issue moves to another', async () => {
    const scenario = await seed()
    const first = await openIssueChat(scenario, scenario.memberId)
    const nextAgentId = randomUUID()
    await testDb.db.insert(schema.agent).values({
      id: nextAgentId,
      workspaceId: scenario.workspaceId,
      ownerUserId: scenario.ownerId,
      name: 'Next agent',
      status: 'active',
    })

    const next = { ...scenario, activeAgentId: nextAgentId }
    const second = await openIssueChat(next, scenario.memberId)

    expect(second.id).not.toBe(first.id)
    expect(second.agentId).toBe(nextAgentId)
    expect(await canConnect(scenario, scenario.memberId, first.id)).toBe(true)
    expect(await canConnect(next, scenario.memberId, second.id)).toBe(true)
    expect((await openIssueChat(scenario, scenario.memberId)).id).toBe(first.id)
  })

  it('refuses a caller-chosen chat ID', async () => {
    const scenario = await seed()
    for (const id of [scenario.issueId, randomUUID()]) {
      const response = await call(scenario, scenario.memberId, {
        method: 'POST',
        body: { id, agent_id: scenario.activeAgentId },
      })
      expect(response.status).toBe(400)
    }
    expect(
      await testDb.db.$count(
        schema.chatThread,
        eq(schema.chatThread.workspaceId, scenario.workspaceId),
      ),
    ).toBe(0)
  })

  it("deletes only the member's own transcript", async () => {
    const scenario = await seed()
    const mine = await openIssueChat(scenario, scenario.memberId)
    const theirs = await openIssueChat(scenario, scenario.otherId)

    const denied = await call(scenario, scenario.memberId, {
      method: 'DELETE',
      id: theirs.id,
    })
    expect(denied.status).toBe(404)
    expect(runtime.deleteThread).not.toHaveBeenCalled()

    const deleted = await call(scenario, scenario.memberId, {
      method: 'DELETE',
      id: mine.id,
    })
    expect(deleted.status).toBe(204)
    expect(runtime.deleteThread.mock.calls).toEqual([[mine.runtime_key]])
    expect(
      await canConnect(scenario, scenario.otherId, theirs.runtime_key),
    ).toBe(true)
  })
})
