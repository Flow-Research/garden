import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as runtimeDb from '@garden/db/runtime'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { createIssueFromChat } from './chat-sub-agent-tools'
import { loadDecideAnalysisDelivery } from './decide-analysis-chat'
import {
  listDocuments,
  type DocumentToolContext,
} from './documents/document-tools'
import { RuntimeMcpController, type McpHost } from './runtime-mcp-controller'

let testDb: TestDb

vi.mock('@garden/db/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof runtimeDb>()),
  getPooledDb: () => testDb.db,
}))

// Only the workspace and code execution tools need the Workers runtime.
vi.mock('@cloudflare/computer', () => ({ Workspace: class {} }))
vi.mock('@cloudflare/think/tools/execute', () => ({}))

type ChatContext = Parameters<typeof createIssueFromChat>[0]

/** Two members chat about one issue with one agent; each acts as themselves. */
describe('acting identity in issue chats', () => {
  const workspaceId = randomUUID()
  const agentId = randomUUID()
  const issueId = randomUUID()
  const first = { threadId: randomUUID(), userId: randomUUID() }
  const second = { threadId: randomUUID(), userId: randomUUID() }
  const chats = [first, second]

  beforeAll(async () => {
    testDb = await startTestDb()
    const { db } = testDb
    await db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Issue chats',
      slug: `issue-chats-${workspaceId}`,
    })
    await db.insert(schema.user).values(
      chats.map(({ userId }) => ({
        id: userId,
        name: 'Member',
        email: `${userId}@example.com`,
      })),
    )
    await db.insert(schema.member).values(
      chats.map(({ userId }) => ({
        organizationId: workspaceId,
        userId,
        role: 'member',
      })),
    )
    await db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: first.userId,
      name: 'Agent',
      hostName: agentId,
      permissions: { full_access: true },
    })
    await db.insert(schema.issue).values({
      id: issueId,
      workspaceId,
      number: 1,
      title: 'Shared issue',
      createdBy: first.userId,
    })
    for (const { threadId, userId } of chats) {
      await db.insert(schema.chatThread).values({
        id: threadId,
        workspaceId,
        ownerUserId: userId,
        agentId,
        primaryIssueId: issueId,
        runtimeKind: 'issue_run',
        runtimeKey: threadId,
        title: 'Shared issue',
      })
      await db.insert(schema.document).values({
        workspaceId,
        ownerUserId: userId,
        threadId,
        filename: `${userId}.docx`,
        fileType: 'docx',
      })
    }
  }, 120_000)

  afterAll(async () => await testDb?.cleanup())

  function connectorIdentity(name: string) {
    const controller = new RuntimeMcpController({
      name,
      env: { HYPERDRIVE: { connectionString: testDb.databaseUrl } },
    } as McpHost)
    return controller['resolveRuntimeIdentity']()
  }

  const toolContext = (threadId: string): ChatContext => ({
    databaseUrl: testDb.databaseUrl,
    threadId,
    issueRunEnv: {} as ChatContext['issueRunEnv'],
  })

  it('uses the owner of the connected chat for tools and connectors', async () => {
    // Touching the first row used to change which owner a shared key matched.
    for (const touched of [null, first.threadId]) {
      if (touched) {
        await testDb.db
          .update(schema.chatThread)
          .set({ lastMessage: 'Touched' })
          .where(eq(schema.chatThread.id, touched))
      }
      for (const { threadId, userId } of chats) {
        expect((await connectorIdentity(threadId)).unwrap()).toEqual({
          threadId,
          workspaceId,
          userId,
          agentId,
        })

        const title = `From ${threadId} ${touched ?? 'untouched'}`
        const created = await createIssueFromChat(toolContext(threadId), {
          title,
        })
        expect(created.isOk()).toBe(true)
        const [issue] = await testDb.db
          .select({ createdBy: schema.issue.createdBy })
          .from(schema.issue)
          .where(eq(schema.issue.title, title))
        expect(issue?.createdBy).toBe(userId)

        expect(
          await listDocuments({
            databaseUrl: testDb.databaseUrl,
            threadId,
            workspace: {} as DocumentToolContext['workspace'],
          }),
        ).toMatchObject({ documents: [{ filename: `${userId}.docx` }] })
      }
    }
  })

  it("delivers a Decide answer to the run's current chat only", async () => {
    const { db } = testDb
    const [run] = await db
      .insert(schema.decideAnalysisRun)
      .values({
        workspaceId,
        ownerUserId: first.userId,
        threadId: first.threadId,
        agentId,
        agentRuntimeName: agentId,
        idempotencyKey: randomUUID(),
        workflowInstanceId: randomUUID(),
        question: 'Why?',
        status: 'completed',
      })
      .returning()
    const delivery = { runId: run!.id, attempt: 1 }
    const moveTo = (threadId: string) =>
      db
        .update(schema.decideAnalysisRun)
        .set({ threadId })
        .where(eq(schema.decideAnalysisRun.id, delivery.runId))

    expect(await loadDecideAnalysisDelivery(db, delivery)).toMatchObject({
      runtimeKey: first.threadId,
    })
    expect(
      await loadDecideAnalysisDelivery(db, { ...delivery, attempt: 2 }),
    ).toBeNull()

    // Migration 0089 moves a run to its chat's new ID while it is active.
    const replacementId = randomUUID()
    await db.insert(schema.chatThread).values({
      id: replacementId,
      workspaceId,
      ownerUserId: first.userId,
      agentId,
      runtimeKey: replacementId,
      title: 'Replacement',
    })
    await moveTo(replacementId)
    expect(await loadDecideAnalysisDelivery(db, delivery)).toMatchObject({
      runtimeKey: replacementId,
    })

    await moveTo(second.threadId)
    expect(await loadDecideAnalysisDelivery(db, delivery)).toBeNull()
  })

  it('resolves no identity for a runtime named by the issue', async () => {
    expect((await connectorIdentity(issueId)).isErr()).toBe(true)
    expect(
      (await createIssueFromChat(toolContext(issueId), { title: 'x' })).isErr(),
    ).toBe(true)
  })
})
