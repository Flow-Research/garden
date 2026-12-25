import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '../schema/index.js'
import {
  MIGRATIONS_DIR,
  startTestDb,
  type TestDb,
} from '../testing/container.js'

describe('0089 chat runtime isolation migration', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb({ migrationsUpTo: 88 })
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('moves every issue chat off the issue runtime and keeps its records', async () => {
    const { db } = testDb
    const workspaceId = randomUUID()
    const userA = randomUUID()
    const userB = randomUUID()
    const agentId = randomUUID()
    const issueId = randomUUID()
    const deletedIssueId = randomUUID()
    const claimedIssueId = randomUUID()
    const apiChatId = randomUUID()
    const plainChatId = randomUUID()

    await db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Chats',
      slug: `chats-${workspaceId}`,
    })
    await db.insert(schema.user).values([
      { id: userA, email: `${userA}@example.test`, name: 'A' },
      { id: userB, email: `${userB}@example.test`, name: 'B' },
    ])
    await db
      .insert(schema.agent)
      .values({ id: agentId, workspaceId, ownerUserId: userA, name: 'Agent' })
    await db.insert(schema.issue).values(
      [issueId, claimedIssueId].map((id, index) => ({
        id,
        workspaceId,
        number: index + 1,
        title: 'Issue',
        createdBy: userA,
      })),
    )
    const updatedAt = new Date('2026-01-02T03:04:05.000Z')
    const chat = {
      workspaceId,
      agentId,
      lastMessage: 'A reply',
      updatedAt,
    }
    await db.insert(schema.chatThread).values([
      {
        ...chat,
        id: issueId,
        ownerUserId: userA,
        primaryIssueId: issueId,
        runtimeKind: 'issue_run',
        runtimeKey: issueId,
        title: 'Opened from the web app',
      },
      {
        ...chat,
        id: apiChatId,
        ownerUserId: userB,
        primaryIssueId: issueId,
        runtimeKind: 'issue_run',
        runtimeKey: issueId,
        title: 'Opened from the API',
      },
      {
        ...chat,
        id: deletedIssueId,
        ownerUserId: userA,
        runtimeKind: 'issue_run',
        runtimeKey: deletedIssueId,
        title: 'Issue since deleted',
      },
      {
        ...chat,
        id: claimedIssueId,
        ownerUserId: userB,
        runtimeKey: claimedIssueId,
        title: 'Plain chat that claimed an issue ID',
      },
      {
        ...chat,
        id: plainChatId,
        ownerUserId: userA,
        runtimeKey: plainChatId,
        title: 'Plain chat',
      },
    ])
    await db.insert(schema.document).values({
      workspaceId,
      ownerUserId: userA,
      threadId: issueId,
      filename: 'notes.docx',
      fileType: 'docx',
    })
    await db
      .insert(schema.permissionRequest)
      .values({ id: randomUUID(), agentId, threadId: issueId })
    await db.insert(schema.agentProposalRequest).values({
      id: randomUUID(),
      agentId,
      pendingAgentId: agentId,
      threadId: issueId,
    })
    await db.insert(schema.decideAnalysisRun).values({
      workspaceId,
      ownerUserId: userA,
      threadId: issueId,
      agentId,
      agentRuntimeName: agentId,
      idempotencyKey: 'key',
      workflowInstanceId: randomUUID(),
      question: 'Why?',
    })
    await db.insert(schema.chatMessageRating).values({
      threadId: issueId,
      messageId: 'message',
      userId: userA,
      rating: 'up',
    })

    await migrate(db, { migrationsFolder: MIGRATIONS_DIR })

    const rows = await db.select().from(schema.chatThread)
    const byTitle = new Map(rows.map((row) => [row.title, row]))
    expect(rows).toHaveLength(5)
    expect(rows.every((row) => row.runtimeKey === row.id)).toBe(true)
    // The issue IDs name the old shared runtimes, so no chat may use one.
    const ids = rows.map((row) => row.id)
    for (const oldKey of [issueId, deletedIssueId, claimedIssueId]) {
      expect(ids).not.toContain(oldKey)
    }

    const webChat = byTitle.get('Opened from the web app')
    expect(webChat).toMatchObject({
      ownerUserId: userA,
      primaryIssueId: issueId,
      lastMessage: '',
      updatedAt,
    })
    expect(byTitle.get('Opened from the API')).toMatchObject({
      id: apiChatId,
      ownerUserId: userB,
      lastMessage: '',
    })
    expect(byTitle.get('Plain chat')).toMatchObject({
      id: plainChatId,
      lastMessage: 'A reply',
    })

    for (const table of [
      schema.document,
      schema.permissionRequest,
      schema.agentProposalRequest,
      schema.decideAnalysisRun,
      schema.chatMessageRating,
    ]) {
      const records = await db.select({ threadId: table.threadId }).from(table)
      expect(records).toEqual([{ threadId: webChat?.id }])
    }

    const violation = (
      change: Partial<typeof schema.chatThread.$inferInsert>,
    ) =>
      db
        .update(schema.chatThread)
        .set(change)
        .where(eq(schema.chatThread.id, plainChatId))
        .then(
          () => 'accepted',
          (error: { cause?: { constraint?: string } }) =>
            error.cause?.constraint,
        )
    expect(await violation({ runtimeKey: issueId })).toBe(
      'chat_thread_runtime_key_is_id',
    )
    // The web app used the issue ID as the new chat's ID.
    expect(
      await violation({
        id: issueId,
        runtimeKey: issueId,
        primaryIssueId: issueId,
      }),
    ).toBe('chat_thread_id_is_not_issue_id')
  })
})
