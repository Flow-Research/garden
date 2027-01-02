import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import {
  TEST_DB_HOOK_TIMEOUT_MS,
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamIssue,
  seedTeamRow,
  seedWorkspace,
} from '../teams/-fixtures'
import { Route as ThreadsRoute } from './threads'

vi.mock('@/lib/server/env', () => ({ appEnv: {} }))
vi.mock('@/lib/posthog-server', () => ({ capturePostHogEvent: vi.fn() }))
// Workers RPC and R2 are outside this route and SQL proof.
vi.mock('@garden/agent-runtime', () => ({}))
vi.mock('@/lib/server/builtin-skills', () => ({ seedBuiltinSkills: vi.fn() }))
vi.mock('agents', () => ({ getAgentByName: vi.fn() }))

const TEAM_TITLE = 'Team issue 1'
const WORKSPACE_TITLE = 'Team issue 2'
/** Not a default, so its absence from a response is meaningful. */
const TEAM_STATUS = 'in_review'

type ThreadBody = {
  id: string
  title: string
  lastMessage: string
  primaryIssue: { id: string; title: string; status: string } | null
}

describe('issue access in chat thread routes', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => await testDb?.cleanup())

  async function seedScenario() {
    const fixture = await seedWorkspace(testDb)
    const { workspaceId, ownerId, memberId, activeAgentId } = fixture
    const teamId = await seedTeamRow(testDb, {
      workspaceId,
      name: 'Engineering',
      ownerUserId: ownerId,
      memberUserIds: [memberId],
    })
    const issue = { workspaceId, createdBy: ownerId }
    const teamIssueId = await seedTeamIssue(testDb, {
      ...issue,
      teamId,
      number: 1,
    })
    const workspaceIssueId = await seedTeamIssue(testDb, {
      ...issue,
      teamId: null,
      number: 2,
    })
    await testDb.db
      .update(schema.issue)
      .set({ status: TEAM_STATUS })
      .where(eq(schema.issue.id, teamIssueId))
    // The agent has no host name yet, so a denied link must not assign one.
    await testDb.db.insert(schema.issueRun).values({
      id: randomUUID(),
      workspaceId,
      agentId: activeAgentId,
      hostName: activeAgentId,
      issueId: teamIssueId,
      status: 'succeeded',
    })
    const leaveTeam = (userId: string) =>
      testDb.db
        .delete(schema.teamMember)
        .where(eq(schema.teamMember.userId, userId))
    const leaveWorkspace = (userId: string) =>
      testDb.db
        .delete(schema.member)
        .where(
          and(
            eq(schema.member.organizationId, workspaceId),
            eq(schema.member.userId, userId),
          ),
        )
    return {
      ...fixture,
      teamId,
      teamIssueId,
      workspaceIssueId,
      leaveTeam,
      leaveWorkspace,
    }
  }
  type Scenario = Awaited<ReturnType<typeof seedScenario>>

  async function call(args: {
    workspaceId: string
    userId: string | null
    body?: Record<string, unknown>
  }): Promise<Response> {
    const method = args.body ? 'POST' : 'GET'
    const request = jsonRequest(
      'https://garden.test/api/chat/threads',
      args.workspaceId,
      method,
      args.body,
    )
    const context = makeContext({
      testDb,
      userId: args.userId ?? randomUUID(),
      role: 'member',
      request,
    })
    if (!args.userId) context.auth.getSession = async () => null
    return handlerFor(
      ThreadsRoute,
      method,
    )(invocation(context, request, {}, '/api/chat/threads'))
  }

  const link = (
    scenario: Scenario,
    userId: string | null,
    issueId: string,
    workspaceId = scenario.workspaceId,
  ) =>
    call({
      workspaceId,
      userId,
      body: {
        primary_issue_id: issueId,
        agent_id: scenario.activeAgentId,
        title: 'My chat',
      },
    })

  /** Adds a linked chat directly, as if it was linked while access was held. */
  async function seedLinkedThread(
    scenario: Scenario,
    ownerUserId: string,
    issueId: string,
    title = 'New Chat',
  ) {
    const id = randomUUID()
    await testDb.db
      .update(schema.agent)
      .set({ hostName: scenario.activeAgentId })
      .where(eq(schema.agent.id, scenario.activeAgentId))
    await testDb.db.insert(schema.chatThread).values({
      id,
      workspaceId: scenario.workspaceId,
      ownerUserId,
      agentId: scenario.activeAgentId,
      primaryIssueId: issueId,
      runtimeKey: id,
      title,
      lastMessage: 'My last message',
    })
    return id
  }

  async function listThreads(scenario: Scenario, userId: string) {
    const response = await call({ workspaceId: scenario.workspaceId, userId })
    expect(response.status).toBe(200)
    const text = await response.text()
    return { text, threads: JSON.parse(text) as ThreadBody[] }
  }

  async function writes(scenario: Scenario) {
    const threads = await testDb.db.select().from(schema.chatThread)
    const [agent] = await testDb.db
      .select({ hostName: schema.agent.hostName })
      .from(schema.agent)
      .where(eq(schema.agent.id, scenario.activeAgentId))
    return { threads, hostName: agent?.hostName ?? null }
  }

  async function expectDeniedLink(
    scenario: Scenario,
    userId: string | null,
    issueId: string,
    status: number,
    workspaceId?: string,
  ) {
    const before = await writes(scenario)
    const response = await link(scenario, userId, issueId, workspaceId)
    const text = await response.text()
    expect(text).not.toContain(TEAM_TITLE)
    expect(text).not.toContain(WORKSPACE_TITLE)
    expect(text).not.toContain(TEAM_STATUS)
    expect(response.status).toBe(status)
    // Missing, foreign and hidden issues must be indistinguishable.
    if (status === 404 && !text.includes('Workspace not found')) {
      expect(JSON.parse(text)).toEqual({ error: 'Issue not found' })
    }
    expect(await writes(scenario)).toEqual(before)
  }

  describe('POST with an issue', () => {
    it('links a Team issue for a Team member and a workspace admin', async () => {
      const scenario = await seedScenario()
      for (const userId of [scenario.memberId, scenario.adminId]) {
        const response = await link(scenario, userId, scenario.teamIssueId)
        expect(response.status).toBe(201)
        expect(((await response.json()) as ThreadBody).primaryIssue).toEqual(
          expect.objectContaining({
            id: scenario.teamIssueId,
            title: TEAM_TITLE,
            status: TEAM_STATUS,
          }),
        )
      }
    })

    it('denies a workspace member outside the Team', async () => {
      const scenario = await seedScenario()
      await expectDeniedLink(
        scenario,
        scenario.otherId,
        scenario.teamIssueId,
        404,
      )
    })

    it('denies a former Team member who linked it before', async () => {
      const scenario = await seedScenario()
      const linked = await link(
        scenario,
        scenario.memberId,
        scenario.teamIssueId,
      )
      expect(linked.status).toBe(201)
      await scenario.leaveTeam(scenario.memberId)
      await expectDeniedLink(
        scenario,
        scenario.memberId,
        scenario.teamIssueId,
        404,
      )
    })

    it('denies a former workspace member who keeps a Team row', async () => {
      const scenario = await seedScenario()
      await scenario.leaveWorkspace(scenario.memberId)
      for (const issueId of [scenario.teamIssueId, scenario.workspaceIssueId]) {
        await expectDeniedLink(scenario, scenario.memberId, issueId, 404)
      }
    })

    it('denies issues of another workspace', async () => {
      const scenario = await seedScenario()
      const elsewhere = await seedWorkspace(testDb)
      for (const issueId of [scenario.teamIssueId, scenario.workspaceIssueId]) {
        await expectDeniedLink(
          scenario,
          elsewhere.ownerId,
          issueId,
          404,
          elsewhere.workspaceId,
        )
      }
    })

    it('denies an issue outside the requested workspace to a member of both', async () => {
      const scenario = await seedScenario()
      const elsewhere = await seedWorkspace(testDb)
      await testDb.db.insert(schema.member).values({
        organizationId: elsewhere.workspaceId,
        userId: scenario.memberId,
        role: 'member',
      })
      await expectDeniedLink(
        scenario,
        scenario.memberId,
        scenario.teamIssueId,
        404,
        elsewhere.workspaceId,
      )
    })

    it('answers the same for an issue that does not exist', async () => {
      const scenario = await seedScenario()
      await expectDeniedLink(scenario, scenario.memberId, randomUUID(), 404)
    })

    it('titles an issue chat from the issue without saving the title', async () => {
      const scenario = await seedScenario()
      const open = () =>
        call({
          workspaceId: scenario.workspaceId,
          userId: scenario.memberId,
          body: {
            primary_issue_id: scenario.teamIssueId,
            agent_id: scenario.activeAgentId,
          },
        })
      const response = await open()
      expect(response.status).toBe(201)
      const created = (await response.json()) as ThreadBody
      expect(created.title).toBe(TEAM_TITLE)

      await scenario.leaveTeam(scenario.memberId)
      const { text, threads } = await listThreads(scenario, scenario.memberId)
      expect(text).not.toContain(TEAM_TITLE)
      expect(threads).toEqual([
        expect.objectContaining({
          id: created.id,
          title: 'Issue chat',
          primaryIssue: null,
        }),
      ])
    })

    it('does not save an issue title sent by an older web client', async () => {
      const scenario = await seedScenario()
      const response = await call({
        workspaceId: scenario.workspaceId,
        userId: scenario.memberId,
        body: {
          primary_issue_id: scenario.teamIssueId,
          agent_id: scenario.activeAgentId,
          title: TEAM_TITLE,
        },
      })
      expect(response.status).toBe(201)
      expect(((await response.json()) as ThreadBody).title).toBe(TEAM_TITLE)

      await scenario.leaveTeam(scenario.memberId)
      const { text } = await listThreads(scenario, scenario.memberId)
      expect(text).not.toContain(TEAM_TITLE)
    })

    it('does not reopen a chat that is being linked to another issue', async () => {
      const scenario = await seedScenario()
      const id = await seedLinkedThread(
        scenario,
        scenario.memberId,
        scenario.teamIssueId,
      )
      const relink = await testDb.pool.connect()
      await relink.query('begin')
      await relink.query(
        'update chat_thread set primary_issue_id = $1 where id = $2',
        [scenario.workspaceIssueId, id],
      )
      const opening = call({
        workspaceId: scenario.workspaceId,
        userId: scenario.memberId,
        body: { primary_issue_id: scenario.teamIssueId },
      })
      // Commit only once the reopen is waiting on the relinked row.
      await vi.waitFor(async () => {
        const waiting = await testDb.pool.query(
          `select 1 from pg_locks
           where not granted and pid in (
             select pid from pg_stat_activity
             where datname = current_database()
           )`,
        )
        expect(waiting.rowCount).toBeGreaterThan(0)
      })
      await relink.query('commit')
      relink.release()

      const opened = (await (await opening).json()) as ThreadBody
      expect(opened.id).not.toBe(id)
      expect(opened.primaryIssue?.id).toBe(scenario.teamIssueId)
      const threads = await testDb.db
        .select({
          id: schema.chatThread.id,
          primaryIssueId: schema.chatThread.primaryIssueId,
        })
        .from(schema.chatThread)
        .where(eq(schema.chatThread.workspaceId, scenario.workspaceId))
      expect(threads).toHaveLength(2)
      expect(threads).toEqual(
        expect.arrayContaining([
          { id, primaryIssueId: scenario.workspaceIssueId },
          { id: opened.id, primaryIssueId: scenario.teamIssueId },
        ]),
      )
    })

    it('keeps a renamed chat title when the issue is opened again', async () => {
      const scenario = await seedScenario()
      const id = await seedLinkedThread(
        scenario,
        scenario.memberId,
        scenario.teamIssueId,
        'My own title',
      )
      const response = await call({
        workspaceId: scenario.workspaceId,
        userId: scenario.memberId,
        body: { primary_issue_id: scenario.teamIssueId },
      })
      expect(await response.json()).toMatchObject({ id, title: 'My own title' })
    })

    it('requires a session', async () => {
      const scenario = await seedScenario()
      await expectDeniedLink(scenario, null, scenario.teamIssueId, 401)
    })

    it('links an issue with no Team for any workspace member', async () => {
      const scenario = await seedScenario()
      const response = await link(
        scenario,
        scenario.otherId,
        scenario.workspaceIssueId,
      )
      expect(response.status).toBe(201)
      expect(((await response.json()) as ThreadBody).primaryIssue?.title).toBe(
        WORKSPACE_TITLE,
      )
    })
  })

  describe('GET with linked issues', () => {
    it('shows Team issue details to a Team member and a workspace admin', async () => {
      const scenario = await seedScenario()
      for (const userId of [scenario.memberId, scenario.adminId]) {
        const id = await seedLinkedThread(
          scenario,
          userId,
          scenario.teamIssueId,
        )
        const { threads } = await listThreads(scenario, userId)
        expect(threads).toEqual([
          expect.objectContaining({
            id,
            title: TEAM_TITLE,
            primaryIssue: expect.objectContaining({ status: TEAM_STATUS }),
          }),
        ])
      }
    })

    it('keeps the chat but hides issue details outside the Team', async () => {
      const scenario = await seedScenario()
      const hidden = await seedLinkedThread(
        scenario,
        scenario.otherId,
        scenario.teamIssueId,
      )
      const visible = await seedLinkedThread(
        scenario,
        scenario.otherId,
        scenario.workspaceIssueId,
      )
      const { text, threads } = await listThreads(scenario, scenario.otherId)
      expect(text).not.toContain(TEAM_TITLE)
      expect(text).not.toContain(TEAM_STATUS)
      expect(threads).toHaveLength(2)
      expect(threads.find((thread) => thread.id === hidden)).toMatchObject({
        title: 'Issue chat',
        lastMessage: 'My last message',
        primaryIssue: null,
      })
      expect(threads.find((thread) => thread.id === visible)).toMatchObject({
        title: WORKSPACE_TITLE,
        primaryIssue: { title: WORKSPACE_TITLE },
      })
    })

    it('hides issue details once the owner leaves the Team', async () => {
      const scenario = await seedScenario()
      const id = await seedLinkedThread(
        scenario,
        scenario.memberId,
        scenario.teamIssueId,
      )
      const before = await listThreads(scenario, scenario.memberId)
      expect(before.text).toContain(TEAM_TITLE)

      await scenario.leaveTeam(scenario.memberId)
      const { text, threads } = await listThreads(scenario, scenario.memberId)
      expect(text).not.toContain(TEAM_TITLE)
      expect(text).not.toContain(TEAM_STATUS)
      expect(threads).toEqual([
        expect.objectContaining({
          id,
          title: 'Issue chat',
          primaryIssue: null,
        }),
      ])
    })

    it('keeps a saved chat title when the linked issue is hidden', async () => {
      const scenario = await seedScenario()
      await seedLinkedThread(
        scenario,
        scenario.otherId,
        scenario.teamIssueId,
        'My own title',
      )
      const { threads } = await listThreads(scenario, scenario.otherId)
      expect(threads).toEqual([
        expect.objectContaining({ title: 'My own title', primaryIssue: null }),
      ])
    })

    it('lists nothing after the owner leaves the workspace', async () => {
      const scenario = await seedScenario()
      await seedLinkedThread(scenario, scenario.memberId, scenario.teamIssueId)
      await scenario.leaveWorkspace(scenario.memberId)
      const { threads } = await listThreads(scenario, scenario.memberId)
      expect(threads).toEqual([])
    })

    it('lists nothing to a member of another workspace', async () => {
      const scenario = await seedScenario()
      await seedLinkedThread(scenario, scenario.memberId, scenario.teamIssueId)
      const elsewhere = await seedWorkspace(testDb)
      const { threads } = await listThreads(scenario, elsewhere.ownerId)
      expect(threads).toEqual([])
    })

    it('requires a session', async () => {
      const scenario = await seedScenario()
      const response = await call({
        workspaceId: scenario.workspaceId,
        userId: null,
      })
      expect(response.status).toBe(401)
    })
  })
})
