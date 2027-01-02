import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type * as runtimeDb from '@garden/db/runtime'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { createChatSubAgentTools } from './chat-sub-agent-tools'

type ChatToolsInput = Parameters<typeof createChatSubAgentTools>[0]
let testDb: TestDb

vi.mock('@garden/db/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof runtimeDb>()),
  getPooledDb: () => testDb.db,
}))

// Only the workspace and code execution tools need the Workers runtime.
vi.mock('@cloudflare/computer/tools/ai-sdk', () => ({
  createAITools: () => ({ read: { execute: vi.fn() } }),
}))
vi.mock('@cloudflare/think/tools/execute', () => ({
  createExecuteTool: vi.fn(),
}))

describe('chat read_run Team visibility', () => {
  const workspaceId = randomUUID()
  const agentId = randomUUID()
  const teamId = randomUUID()
  const teamIssueId = randomUUID()
  const workspaceIssueId = randomUUID()
  const latestRunId = randomUUID()
  const earlierRunId = randomUUID()
  const workspaceRunId = randomUUID()
  const getRunPlan = vi.fn(async () => [])
  const notFound = { status: 'error', error: 'Issue not found.' }

  async function addUser(role: 'owner' | 'admin' | 'member') {
    const userId = randomUUID()
    await testDb.db.insert(schema.user).values({
      id: userId,
      name: role,
      email: `${userId}@example.com`,
    })
    await testDb.db
      .insert(schema.member)
      .values({ organizationId: workspaceId, userId, role })
    return userId
  }

  beforeAll(async () => {
    testDb = await startTestDb()
    const { db } = testDb
    await db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Chat runs',
      slug: `runs-${workspaceId}`,
    })
    const leadId = await addUser('member')
    await db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: leadId,
      name: 'Chat agent',
      hostName: agentId,
      permissions: { full_access: true },
    })
    await db.insert(schema.team).values({
      id: teamId,
      workspaceId,
      name: 'Engineering',
      ownerUserId: leadId,
      createdBy: leadId,
    })
    await db.insert(schema.teamMember).values({
      id: randomUUID(),
      teamId,
      workspaceId,
      userId: leadId,
      createdBy: leadId,
    })
    const issue = { workspaceId, createdBy: leadId }
    await db.insert(schema.issue).values([
      { ...issue, id: teamIssueId, teamId, number: 1, title: 'Team issue' },
      { ...issue, id: workspaceIssueId, number: 2, title: 'Workspace issue' },
      { ...issue, id: randomUUID(), number: 3, title: 'No runs' },
      {
        ...issue,
        id: randomUUID(),
        teamId,
        number: 4,
        title: 'Team issue without runs',
      },
    ])
    const run = {
      workspaceId,
      agentId,
      hostName: agentId,
      issueId: teamIssueId,
    }
    await db.insert(schema.issueRun).values([
      { ...run, id: earlierRunId, status: 'succeeded', createdAt: new Date(0) },
      { ...run, id: latestRunId, status: 'waiting_for_input' },
      {
        ...run,
        id: workspaceRunId,
        issueId: workspaceIssueId,
        status: 'running',
      },
    ])
    await db.insert(schema.issueRunEvent).values({
      id: randomUUID(),
      workspaceId,
      issueId: teamIssueId,
      runId: latestRunId,
      seq: 1,
      eventType: 'issue_run:input_requested',
      message: 'Team decision',
      payload: { question: 'Which draft?' },
    })
    await db.insert(schema.issueWorkProduct).values({
      id: randomUUID(),
      workspaceId,
      issueId: teamIssueId,
      runId: latestRunId,
      type: 'brief',
      title: 'Private draft',
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    getRunPlan.mockClear()
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function openChat(ownerUserId: string) {
    const threadId = randomUUID()
    await testDb.db.insert(schema.chatThread).values({
      id: threadId,
      workspaceId,
      ownerUserId,
      agentId,
      runtimeKey: threadId,
      title: 'Chat',
    })
    const tools = createChatSubAgentTools({
      threadId,
      databaseUrl: testDb.databaseUrl,
      ctx: {} as DurableObjectState,
      documentFiles: {} as ChatToolsInput['documentFiles'],
      workspace: {} as ChatToolsInput['workspace'],
      loader: {} as WorkerLoader,
      getSandbox: vi.fn(),
      brain: {} as ChatToolsInput['brain'],
      issueRunEnv: {
        HYPERDRIVE: { connectionString: testDb.databaseUrl },
        AgentDO: {
          idFromName: (name) => name,
          get: () => ({
            getRunPlan,
            startIssueRunWorkflow: vi.fn(),
            cancelIssueRun: vi.fn(),
          }),
        },
      },
    })
    return (target: string) =>
      tools.read_run?.execute?.(
        { run_id_or_issue_identifier: target },
        { toolCallId: randomUUID(), messages: [], context: {} },
      )
  }

  it.each([
    { path: 'issue identifier', target: 'ISS-1', missing: 'ISS-999' },
    { path: 'run UUID', target: latestRunId, missing: randomUUID() },
  ])(
    'hides a Team run by $path from an outsider without reading details',
    async ({ target, missing }) => {
      const read = await openChat(await addUser('member'))
      const queries = vi.spyOn(testDb.pool, 'query')
      expect(await read(target)).toEqual(notFound)
      expect(await read(missing)).toEqual(notFound)
      expect(getRunPlan).not.toHaveBeenCalled()
      const statements = JSON.stringify(queries.mock.calls)
      expect(statements).toContain('chat_thread')
      expect(statements).not.toMatch(/issue_run_event|issue_work_product/i)
    },
  )

  it('rechecks both paths in the same chat after the owner leaves the Team', async () => {
    const userId = await addUser('member')
    const id = randomUUID()
    await testDb.db
      .insert(schema.teamMember)
      .values({ id, teamId, workspaceId, userId, createdBy: userId })
    const read = await openChat(userId)
    expect(await read('ISS-1')).toMatchObject({
      status: 'ok',
      value: {
        status: 'waiting_for_input',
        last_event_summary: 'Team decision',
        pending_question: { question: 'Which draft?' },
        work_products_summary: [{ title: 'Private draft' }],
      },
    })
    expect(await read(earlierRunId)).toMatchObject({
      status: 'ok',
      value: { status: 'succeeded' },
    })
    expect(getRunPlan).toHaveBeenCalledTimes(2)

    await testDb.db
      .delete(schema.teamMember)
      .where(eq(schema.teamMember.id, id))
    expect(await read('ISS-1')).toEqual(notFound)
    expect(await read(earlierRunId)).toEqual(notFound)
    expect(getRunPlan).toHaveBeenCalledTimes(2)
  })

  it('denies both lookups after workspace removal even with a retained Team membership', async () => {
    const userId = await addUser('member')
    await testDb.db.insert(schema.teamMember).values({
      id: randomUUID(),
      teamId,
      workspaceId,
      userId,
      createdBy: userId,
    })
    const read = await openChat(userId)
    expect(await read('ISS-1')).toMatchObject({ status: 'ok' })
    expect(await read('ISS-2')).toMatchObject({ status: 'ok' })

    await testDb.db
      .delete(schema.member)
      .where(eq(schema.member.userId, userId))
    getRunPlan.mockClear()
    const queries = vi.spyOn(testDb.pool, 'query')
    for (const target of ['ISS-1', latestRunId, 'ISS-2', workspaceRunId]) {
      expect(await read(target)).toEqual(notFound)
    }
    expect(getRunPlan).not.toHaveBeenCalled()
    expect(JSON.stringify(queries.mock.calls)).not.toMatch(
      /issue_run_event|issue_work_product/i,
    )
  })

  it.each(['owner', 'admin'] as const)(
    'allows a workspace %s outside the Team',
    async (role) => {
      const read = await openChat(await addUser(role))
      for (const target of ['ISS-1', latestRunId]) {
        expect(await read(target)).toMatchObject({
          status: 'ok',
          value: { status: 'waiting_for_input' },
        })
      }
    },
  )

  it('keeps workspace issues visible and distinguishes a visible issue with no runs', async () => {
    const read = await openChat(await addUser('member'))
    for (const target of ['ISS-2', workspaceRunId]) {
      expect(await read(target)).toMatchObject({
        status: 'ok',
        value: { status: 'running' },
      })
    }
    expect(await read('ISS-4')).toEqual(notFound)
    expect(await read('ISS-3')).toEqual({
      status: 'error',
      error: 'read_run: no run found for ISS-3',
    })
  })
})
