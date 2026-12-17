import { randomUUID } from 'node:crypto'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { eq } from 'drizzle-orm'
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
import { computeInboxItems, reconcileInboxItems } from './inbox-compute'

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
          itemKey: `connector_needed:${issueId}`,
          type: 'connector_needed',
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
        (await getDashboardActivitySnapshot(context, workspaceId)).inbox,
      ).toHaveLength(2)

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
        unreadCount: 1,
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
