import { randomUUID } from 'node:crypto'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getDashboardActivitySnapshot } from '@/features/dashboard/dashboard.server'
import { getInbox } from '@/routes/api/inbox'
import { Route as UnreadCount } from '@/routes/api/inbox/unread-count'
import {
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamIssue,
  seedTeamRow,
  seedWorkspace,
} from '@/routes/api/teams/-fixtures'
import {
  computeInboxItems,
  computeInboxUnreadCount,
  reconcileInboxItems,
} from './inbox-compute'

const mockGetDb = vi.hoisted(() => vi.fn())
vi.mock(import('@/lib/server/db'), async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, getDb: mockGetDb }
})

describe('Inbox Team issue visibility', () => {
  let testDb: TestDb
  beforeAll(async () => {
    testDb = await startTestDb()
    mockGetDb.mockResolvedValue(testDb.db)
  })
  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function scenario() {
    const { workspaceId, memberId, ownerId, otherId, adminId, outsiderId } =
      await seedWorkspace(testDb)
    const teamId = await seedTeamRow(testDb, {
      workspaceId,
      name: 'Design',
      ownerUserId: ownerId,
      memberUserIds: [memberId],
    })
    const issueId = await seedTeamIssue(testDb, {
      workspaceId,
      teamId,
      createdBy: ownerId,
      number: 1,
    })
    const request = jsonRequest(
      'https://garden.test/api/inbox',
      workspaceId,
      'GET',
    )
    const contextFor = (userId: string) =>
      makeContext({ testDb, request, userId, role: 'member' })
    return {
      workspaceId,
      memberId,
      ownerId,
      otherId,
      adminId,
      outsiderId,
      issueId,
      contextFor,
    }
  }

  it.each(['membership revoked', 'issue moved'] as const)(
    'filters persisted cards and counts before reconciliation when %s',
    async (change) => {
      const { workspaceId, memberId, ownerId, issueId, contextFor } =
        await scenario()
      const viewer = { workspaceId, userId: memberId }
      const context = contextFor(memberId)
      const recipient = {
        workspaceId,
        recipientType: 'member',
        recipientId: memberId,
      }
      await testDb.db.insert(schema.inboxItem).values([
        {
          ...recipient,
          id: randomUUID(),
          itemKey: 'standalone',
          type: 'connector_needed',
          title: 'Connect Slack',
          activityAt: new Date(1),
        },
        {
          ...recipient,
          id: randomUUID(),
          itemKey: `review_requested:${issueId}`,
          type: 'review_requested',
          title: 'Secret card',
          issueId,
          activityAt: new Date(2),
        },
      ])
      const unread = async () => {
        const path = '/api/inbox/unread-count'
        const request = jsonRequest(
          'https://garden.test' + path,
          workspaceId,
          'GET',
        )
        const response = await handlerFor(
          UnreadCount,
          'GET',
        )(invocation({ ...context, request }, request, {}, path))
        expect(response.status).toBe(200)
        return response.json()
      }
      expect(await unread()).toEqual({ count: 2 })
      expect(
        await getDashboardActivitySnapshot(context, workspaceId),
      ).toMatchObject({ needsYouCount: 1, inbox: [{}, {}] })

      if (change === 'membership revoked') {
        await testDb.db
          .delete(schema.teamMember)
          .where(eq(schema.teamMember.userId, memberId))
      } else {
        const teamId = await seedTeamRow(testDb, {
          workspaceId,
          name: 'Finance',
          ownerUserId: ownerId,
        })
        await testDb.db
          .update(schema.issue)
          .set({ teamId })
          .where(eq(schema.issue.id, issueId))
      }

      expect(await unread()).toEqual({ count: 1 })
      const activity = await getDashboardActivitySnapshot(context, workspaceId)
      expect(activity).toMatchObject({
        needsYouCount: 0,
        inbox: [{ id: 'standalone' }],
      })
      expect(JSON.stringify(activity)).not.toContain(issueId)
      expect(JSON.stringify(activity)).not.toContain('Secret card')
      expect(await computeInboxItems({ ...viewer, limit: 1 })).toMatchObject([
        { id: 'standalone' },
      ])
      expect(await reconcileInboxItems(viewer)).toMatchObject([
        { id: 'standalone' },
      ])
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const failure = new Error('Reconciliation unavailable')
      mockGetDb.mockRejectedValueOnce(failure)
      const response = await getInbox({ context })
      expect(log).toHaveBeenCalledWith('[inbox] reconcile failed', failure)
      log.mockRestore()
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject([{ id: 'standalone' }])
    },
  )

  it.each([
    { code: '40001', attempts: 2 },
    { code: '23505', attempts: 1 },
  ])(
    'propagates $code after $attempts transaction attempts',
    async ({ code, attempts }) => {
      const error = Object.assign(new Error('transaction failed'), { code })
      const transaction = vi.fn().mockRejectedValue(error)
      mockGetDb.mockResolvedValueOnce({ transaction })
      await expect(
        reconcileInboxItems({
          workspaceId: randomUUID(),
          userId: randomUUID(),
        }),
      ).rejects.toBe(error)
      expect(transaction).toHaveBeenCalledTimes(attempts)
    },
  )

  it('refreshes a new mention when a stale card is read during archival', async () => {
    const { workspaceId, memberId, ownerId, issueId } = await scenario()
    const viewer = { workspaceId, userId: memberId }
    const staleId = randomUUID()
    await testDb.db.insert(schema.inboxItem).values({
      id: staleId,
      workspaceId,
      recipientType: 'member',
      recipientId: memberId,
      itemKey: 'mention:stale',
      type: 'mentioned',
      title: 'Old mention',
      issueId,
      activityAt: new Date(1),
    })
    const commentId = randomUUID()
    await testDb.db.insert(schema.issueComment).values({
      id: commentId,
      issueId,
      authorType: 'user',
      authorId: ownerId,
      body: 'New mention',
      mentions: { users: [memberId] },
    })

    const { refresh } = await testDb.db.transaction(async (tx) => {
      await tx
        .update(schema.inboxItem)
        .set({ read: true })
        .where(eq(schema.inboxItem.id, staleId))
      const refresh = reconcileInboxItems(viewer)
      // Commit the read only once archival is waiting on this row.
      await expect
        .poll(async () => {
          const waiting = await tx.execute(sql`
            select 1 from pg_locks
            where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
          `)
          return waiting.rowCount
        })
        .toBe(1)
      return { refresh }
    })

    expect(await refresh).toMatchObject([
      { id: `mention:${commentId}`, read: false },
    ])
    const [stale] = await testDb.db
      .select()
      .from(schema.inboxItem)
      .where(eq(schema.inboxItem.id, staleId))
    expect(stale).toMatchObject({ archived: true, read: true })
  })

  it('keeps a mention unread when Team access returns during reconciliation', async () => {
    const { workspaceId, memberId, ownerId, issueId } = await scenario()
    const viewer = { workspaceId, userId: memberId }
    const commentId = randomUUID()
    await testDb.db.insert(schema.issueComment).values({
      id: commentId,
      issueId,
      authorType: 'user',
      authorId: ownerId,
      body: 'Please review',
      mentions: { users: [memberId] },
    })
    const unread = [
      { id: `mention:${commentId}`, read: false, archived: false },
    ]
    expect(await reconcileInboxItems(viewer)).toMatchObject(unread)
    const memberships = await testDb.db
      .delete(schema.teamMember)
      .where(eq(schema.teamMember.userId, memberId))
      .returning()
    expect(await computeInboxItems(viewer)).toEqual([])

    const { refresh } = await testDb.db.transaction(async (tx) => {
      // Block the first Inbox query after source discovery until access returns.
      await tx.execute(
        sql`lock table ${schema.inboxItem} in access exclusive mode`,
      )
      const refresh = reconcileInboxItems(viewer)
      await expect
        .poll(async () => {
          const waiting = await tx.execute(sql`
            select 1 from pg_locks
            where relation = 'inbox_item'::regclass and not granted
              and pg_backend_pid() = any(pg_blocking_pids(pid))
          `)
          return waiting.rowCount
        })
        .toBe(1)
      await tx.insert(schema.teamMember).values(memberships)
      return { refresh }
    })

    expect(await refresh).toMatchObject(unread)
    expect(await reconcileInboxItems(viewer)).toMatchObject(unread)
    expect(await computeInboxUnreadCount(viewer)).toBe(1)
  })

  it('only generates mentions for Team members and workspace managers', async () => {
    const { issueId, memberId, otherId, adminId, ownerId, contextFor } =
      await scenario()
    await testDb.db.insert(schema.issueComment).values({
      id: randomUUID(),
      issueId,
      authorType: 'user',
      authorId: ownerId,
      body: 'Private comment',
      mentions: { users: [memberId, otherId, adminId] },
    })
    for (const userId of [memberId, adminId, otherId]) {
      const response = await getInbox({ context: contextFor(userId) })
      expect(response.status).toBe(200)
      const body = await response.json()
      if (userId === otherId) {
        expect(body).toEqual([])
      } else {
        expect(body).toMatchObject([
          {
            issue_id: issueId,
            title: 'Mentioned on Team issue 1',
            body: 'Private comment',
          },
        ])
      }
    }
    const rows = await testDb.db
      .select()
      .from(schema.inboxItem)
      .where(eq(schema.inboxItem.recipientId, otherId))
    expect(rows).toEqual([])

    await testDb.db
      .update(schema.issue)
      .set({ teamId: null })
      .where(eq(schema.issue.id, issueId))
    const response = await getInbox({ context: contextFor(otherId) })
    expect(await response.json()).toMatchObject([
      { issue_id: issueId, body: 'Private comment' },
    ])
  })

  it('rejects an explicit workspace where the recipient is not a member', async () => {
    const { outsiderId, contextFor } = await scenario()
    expect((await getInbox({ context: contextFor(outsiderId) })).status).toBe(
      403,
    )
  })
})
