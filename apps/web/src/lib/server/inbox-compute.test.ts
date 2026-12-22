import { Effect } from 'effect'
import { bindAppEnv, type AppEnv } from './env'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'
import * as schema from '@garden/db/schema'
import {
  archiveAllVisible,
  archiveInboxThread,
  markInboxThreadRead,
} from './inbox-dismissal'
import type * as ServerDb from '@/lib/server/db'
import { startTestDb, type TestDb } from '@garden/db/testing'
import {
  computeInboxItems,
  computeInboxUnreadCount,
  reconcileInboxItems,
} from './inbox-compute'

const mockSource = vi.hoisted(() => vi.fn())
vi.mock('./brain-publish/decision-source', () => ({
  readProposalSource: mockSource,
}))

const mockGetDb = vi.hoisted(() => vi.fn())

vi.mock('@/lib/server/db', async (importOriginal) => {
  const actual = await importOriginal<typeof ServerDb>()
  return { ...actual, getDb: mockGetDb }
})

const TEST_DB_HOOK_TIMEOUT_MS = 120_000

describe('inbox recipient scoping (integration)', () => {
  let testDb: TestDb
  let workspaceId: string
  let ownerUserId: string
  let otherUserId: string
  const otherMemberId = randomUUID()
  let agentId: string
  let issueId: string
  let runId: string
  let proposalId: string
  let workProductId: string

  beforeAll(async () => {
    testDb = await startTestDb()
    mockGetDb.mockResolvedValue(testDb.db)
    workspaceId = randomUUID()
    ownerUserId = randomUUID()
    otherUserId = randomUUID()
    agentId = randomUUID()
    issueId = randomUUID()
    runId = randomUUID()
    proposalId = randomUUID()
    workProductId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Inbox workspace',
      slug: `inbox-${workspaceId}`,
    })
    await testDb.db.insert(schema.user).values([
      { id: ownerUserId, email: `${ownerUserId}@example.com`, name: 'Owner' },
      { id: otherUserId, email: `${otherUserId}@example.com`, name: 'Other' },
    ])
    await testDb.db.insert(schema.member).values([
      {
        id: randomUUID(),
        organizationId: workspaceId,
        userId: ownerUserId,
        role: 'owner',
      },
      {
        id: otherMemberId,
        organizationId: workspaceId,
        userId: otherUserId,
        role: 'member',
      },
    ])
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId,
      name: 'Garden',
    })
    await testDb.db.insert(schema.issue).values({
      id: issueId,
      workspaceId,
      number: 1,
      title: 'Refund tone guide',
      status: 'in_review',
      createdBy: ownerUserId,
      assigneeType: 'agent',
      assigneeId: agentId,
    })
    await testDb.db.insert(schema.issueRun).values({
      id: runId,
      workspaceId,
      issueId,
      agentId,
      hostName: 'test-host',
      status: 'succeeded',
    })
    await testDb.db.insert(schema.issueWorkProduct).values({
      id: workProductId,
      workspaceId,
      issueId,
      runId,
      agentId,
      type: 'brief',
      status: 'review',
      reviewState: 'pending',
      title: 'Refund tone guide',
      body: 'Three rules for refund replies.',
    })
    await testDb.db.insert(schema.brainWriteProposal).values({
      operationKey: crypto.randomUUID(),
      id: proposalId,
      workspaceId,
      runId: `brain-write-back:issue:${runId}`,
      claimHash: 'hash-1',
      claim: 'Refund replies lead with the decision.',
      kind: 'rule',
      assignedReviewerId: ownerUserId,
      confidence: 0.6,
      scope: { kind: 'org' },
      status: 'pending',
    })
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  it('shows only a generic pending meeting card to current owners and admins', async () => {
    const adminId = randomUUID()
    const approvalId = randomUUID()
    const key = `meeting_approval:${approvalId}`
    await testDb.db.insert(schema.user).values({
      id: adminId,
      email: `${adminId}@example.com`,
      name: 'Admin',
    })
    await testDb.db.insert(schema.member).values({
      id: randomUUID(),
      organizationId: workspaceId,
      userId: adminId,
      role: 'admin',
    })
    await testDb.db.insert(schema.calendarMeeting).values({
      workspaceId,
      meetingKey: 'gcal:meeting-id',
      attendeeUserIds: [otherUserId],
    })
    await testDb.db.insert(schema.meetingNotes).values({
      workspaceId,
      fileId: 'file-id',
      meetingKey: 'gcal:meeting-id',
      organizerUserId: otherUserId,
      leadUserId: ownerUserId,
      calendarKey: 'cal',
      googleEventId: 'meeting-id',
    })
    await testDb.db.insert(schema.meetingApproval).values({
      id: approvalId,
      workspaceId,
      fileId: 'file-id',
      meetingKeys: ['gcal:meeting-id'],
      modifiedTime: '2026-12-14T09:00:00.000Z',
      contentHash: 'a'.repeat(64),
    })

    const owner = { workspaceId, userId: ownerUserId }
    const admin = { workspaceId, userId: adminId }
    const member = { workspaceId, userId: otherUserId }
    await expect(
      testDb.db
        .update(schema.meetingApproval)
        .set({ status: 'pending', requestedAt: new Date() })
        .where(eq(schema.meetingApproval.id, approvalId)),
    ).rejects.toMatchObject({
      cause: { constraint: 'meeting_approval_consent_check' },
    })
    for (const reviewer of [owner, admin]) {
      expect(
        (await reconcileInboxItems(reviewer)).filter(
          (item) => item.type === 'meeting_approval',
        ),
      ).toEqual([])
    }
    expect(
      (await reconcileInboxItems(member)).find((item) => item.id === key),
    ).toMatchObject({
      type: 'meeting_approval',
      body: null,
      details: { approval_id: approvalId },
    })
    expect(await archiveInboxThread({ ...member, itemKey: key })).toBe(
      'decision_required',
    )
    await markInboxThreadRead({ ...member, itemKey: key })
    await archiveAllVisible({ ...member, predicate: (item) => item.read })
    expect(
      (await computeInboxItems(member)).find((item) => item.id === key),
    ).toMatchObject({ read: true, archived: false })
    await testDb.db
      .update(schema.meetingApproval)
      .set({
        status: 'pending',
        submittedByMemberId: otherMemberId,
        requestedAt: new Date(),
      })
      .where(eq(schema.meetingApproval.id, approvalId))
    expect(
      (await computeInboxItems(member)).some((item) => item.id === key),
    ).toBe(false)
    for (const reviewer of [owner, admin]) {
      const items = await reconcileInboxItems(reviewer)
      expect(items.find((item) => item.id === key)).toMatchObject({
        type: 'meeting_approval',
        severity: 'action_required',
        title: 'Meeting notes ready to share',
        body: null,
        details: { approval_id: approvalId },
      })
    }
    expect(
      (await reconcileInboxItems(member)).some((item) => item.id === key),
    ).toBe(false)

    const storedCards = () =>
      testDb.db
        .select()
        .from(schema.inboxItem)
        .where(eq(schema.inboxItem.itemKey, key))
    const cards = await storedCards()
    expect(cards).toHaveLength(3)
    for (const card of cards) {
      expect(card.details).toEqual({ approval_id: approvalId })
      expect(card.body).toBeNull()
      if (card.recipientId !== otherUserId)
        expect(card.title).toBe('Meeting notes ready to share')
    }

    expect(await archiveInboxThread({ ...admin, itemKey: key })).toBe(
      'decision_required',
    )
    await testDb.db.insert(schema.inboxItem).values({
      id: randomUUID(),
      workspaceId,
      recipientType: 'member',
      recipientId: adminId,
      itemKey: `connector_needed:${randomUUID()}:slack`,
      type: 'connector_needed',
      title: 'Connect Slack',
      activityAt: new Date(),
    })
    expect(await archiveAllVisible(admin)).toBe(1)
    expect(await archiveAllVisible(admin)).toBe(0)
    expect(await computeInboxUnreadCount(admin)).toBe(1)
    // A card archived by an older client must become actionable again.
    await testDb.db
      .update(schema.inboxItem)
      .set({ archived: true })
      .where(
        and(
          eq(schema.inboxItem.itemKey, key),
          eq(schema.inboxItem.recipientId, adminId),
        ),
      )
    expect(
      (await reconcileInboxItems(admin)).some((item) => item.id === key),
    ).toBe(true)
    await testDb.db
      .update(schema.member)
      .set({ role: 'member' })
      .where(eq(schema.member.userId, adminId))
    expect(await reconcileInboxItems(admin)).toEqual([])
    expect(await computeInboxUnreadCount(admin)).toBe(0)
    await testDb.db
      .update(schema.member)
      .set({ role: 'admin' })
      .where(eq(schema.member.userId, adminId))
    expect(
      (await computeInboxItems(admin)).some((item) => item.id === key),
    ).toBe(true)
    await testDb.db
      .update(schema.meetingApproval)
      .set({ status: 'superseded' })
      .where(eq(schema.meetingApproval.id, approvalId))
    expect(
      (await computeInboxItems(owner)).some((item) => item.id === key),
    ).toBe(false)
    await reconcileInboxItems(owner)
    await reconcileInboxItems(admin)
    await reconcileInboxItems(member)
    expect((await storedCards()).map((card) => card.archived)).toEqual([
      true,
      true,
      true,
    ])
  })

  it('retains every pending card of a Calendar backfill without crowding other cards out of the list', async () => {
    const workspaceId = randomUUID()
    await testDb.db
      .insert(schema.organization)
      .values({ id: workspaceId, name: 'Backfill', slug: workspaceId })
    const ownerMemberId = randomUUID()
    await testDb.db.insert(schema.member).values({
      id: ownerMemberId,
      organizationId: workspaceId,
      userId: ownerUserId,
      role: 'owner',
    })
    const requests = Array.from({ length: 4400 }, (_, index) => ({
      workspaceId,
      fileId: `file-${index}`,
      meetingKeys: [`gcal:${index}`],
      modifiedTime: '2026-12-14T09:00:00.000Z',
      contentHash: 'a'.repeat(64),
    }))
    await testDb.db.insert(schema.meetingNotes).values(
      requests.map(({ fileId }, index) => ({
        workspaceId,
        fileId,
        meetingKey: `gcal:${index}`,
        organizerUserId: ownerUserId,
        leadUserId: ownerUserId,
        calendarKey: 'cal',
        googleEventId: String(index),
      })),
    )
    await testDb.db.insert(schema.calendarMeeting).values(
      requests.map((_, index) => ({
        workspaceId,
        meetingKey: `gcal:${index}`,
        attendeeUserIds: [ownerUserId],
      })),
    )
    await testDb.db.insert(schema.meetingApproval).values(requests)
    const connectorKey = `connector_needed:${randomUUID()}:slack`
    await testDb.db.insert(schema.inboxItem).values({
      id: randomUUID(),
      workspaceId,
      recipientType: 'member',
      recipientId: ownerUserId,
      itemKey: connectorKey,
      type: 'connector_needed',
      severity: 'action_required',
      title: 'Connect Slack to continue',
      activityAt: new Date('2026-01-01T00:00:00Z'),
    })
    const reviewer = { workspaceId, userId: ownerUserId }
    await reconcileInboxItems(reviewer)
    expect(await computeInboxUnreadCount(reviewer)).toBe(requests.length + 1)
    const items = await computeInboxItems(reviewer)
    expect(
      items.filter((item) => item.type === 'meeting_approval'),
    ).toHaveLength(100)
    expect(items.at(-1)?.id).toBe(connectorKey)
  })

  it('rewrites no unchanged card on repeat reconcile', async () => {
    const workspaceId = randomUUID()
    await testDb.db
      .insert(schema.organization)
      .values({ id: workspaceId, name: 'Repeat', slug: workspaceId })
    const ownerMemberId = randomUUID()
    await testDb.db.insert(schema.member).values({
      id: ownerMemberId,
      organizationId: workspaceId,
      userId: ownerUserId,
      role: 'owner',
    })
    await testDb.db.insert(schema.calendarMeeting).values({
      workspaceId,
      meetingKey: 'gcal:meeting-id',
      attendeeUserIds: [ownerUserId],
    })
    await testDb.db.insert(schema.meetingNotes).values({
      workspaceId,
      fileId: 'file-id',
      meetingKey: 'gcal:meeting-id',
      organizerUserId: ownerUserId,
      leadUserId: ownerUserId,
      calendarKey: 'cal',
      googleEventId: 'meeting-id',
    })
    await testDb.db.insert(schema.meetingApproval).values({
      workspaceId,
      fileId: 'file-id',
      meetingKeys: ['gcal:meeting-id'],
      modifiedTime: '2026-12-14T09:00:00.000Z',
      contentHash: 'a'.repeat(64),
    })
    const reviewer = { workspaceId, userId: ownerUserId }
    const cards = () =>
      testDb.db
        .select({ updatedAt: schema.inboxItem.updatedAt })
        .from(schema.inboxItem)
        .where(eq(schema.inboxItem.workspaceId, workspaceId))
    await reconcileInboxItems(reviewer)
    const first = await cards()
    expect(first).toHaveLength(1)
    expect(
      (await computeInboxItems(reviewer)).find(
        (item) => item.type === 'meeting_approval',
      ),
    ).toMatchObject({ title: 'Meeting notes ready to share' })
    await reconcileInboxItems(reviewer)
    expect(await cards()).toEqual(first)
  })

  it('scopes before limiting and checks live access even on a stored decision card', async (test) => {
    bindAppEnv({ HELIX_URL: 'http://localhost:6968' } as AppEnv)
    const id = randomUUID()
    const key = `brain_proposal:${id}`
    const reviewer = { workspaceId, userId: ownerUserId }
    const decision = {
      workspaceId,
      runId: 'test-review',
      claim: 'Private decision',
      kind: 'decision',
      proposalType: 'decision' as const,
      scope: { kind: 'org' as const },
      confidence: 1,
      supportingPassage: 'Confidential notes',
      sourceMeetingItemId: 'meeting',
      sourceDocumentKey: 'gdrive:file',
      sourceDocumentRevision: 'v1',
    }
    await testDb.db
      .insert(schema.brainWriteProposal)
      .values([
        {
          ...decision,
          id,
          claimHash: id,
          operationKey: id,
          assignedReviewerId: ownerUserId,
        },
        ...Array.from({ length: 100 }, () => ({
          ...decision,
          assignedReviewerId: otherUserId,
          createdAt: new Date(Date.now() + 1000),
          claimHash: randomUUID(),
          operationKey: randomUUID(),
        })),
      ])
    test.onTestFinished(async () => {
      await testDb.db
        .delete(schema.brainWriteProposal)
        .where(eq(schema.brainWriteProposal.runId, 'test-review'))
      await testDb.db
        .delete(schema.inboxItem)
        .where(eq(schema.inboxItem.itemKey, key))
    })
    mockSource.mockReturnValue(
      Effect.succeed({
        meeting: { id: 'meeting', label: 'Planning' },
        scope: { kind: 'members', userIds: [ownerUserId] },
      }),
    )
    const cards = await reconcileInboxItems(reviewer)
    expect(cards.find((item) => item.id === key)).toMatchObject({
      body: decision.claim,
      details: {
        supporting_passage: decision.supportingPassage,
        source_meeting_title: 'Planning',
        visibility: '1 person with access to the meeting and notes',
      },
    })
    const [stored] = await testDb.db
      .select()
      .from(schema.inboxItem)
      .where(eq(schema.inboxItem.itemKey, key))
    expect(stored?.body).toBeNull()
    expect(stored?.details).not.toHaveProperty('supporting_passage')
    const before = await computeInboxUnreadCount(reviewer)
    mockSource.mockReturnValue(Effect.fail(new Error('revoked')))
    expect(
      (await computeInboxItems(reviewer)).some((item) => item.id === key),
    ).toBe(false)
    expect(await computeInboxUnreadCount(reviewer)).toBe(before - 1)
  })

  it('shows the proposal to the run owner', async () => {
    const items = await reconcileInboxItems({
      workspaceId,
      userId: ownerUserId,
    })
    expect(
      items.filter((item) => item.id === `brain_proposal:${proposalId}`),
    ).toHaveLength(1)
  })

  it('hides the proposal from another member', async () => {
    const items = await reconcileInboxItems({
      workspaceId,
      userId: otherUserId,
    })
    expect(
      items.filter((item) => item.id === `brain_proposal:${proposalId}`),
    ).toHaveLength(0)
  })

  it('shows the work product review to the issue owner', async () => {
    const items = await reconcileInboxItems({
      workspaceId,
      userId: ownerUserId,
    })
    expect(
      items.filter((item) => item.id === `wp_review:${workProductId}`),
    ).toHaveLength(1)
  })

  it('hides the work product review from another member', async () => {
    const items = await reconcileInboxItems({
      workspaceId,
      userId: otherUserId,
    })
    expect(
      items.filter((item) => item.id === `wp_review:${workProductId}`),
    ).toHaveLength(0)
  })

  it('attributes the proposal to the producing agent', async () => {
    const items = await reconcileInboxItems({
      workspaceId,
      userId: ownerUserId,
    })
    const proposal = items.find(
      (item) => item.id === `brain_proposal:${proposalId}`,
    )
    expect(proposal?.actor_id).toBe(agentId)
    expect(proposal?.actor_type).toBe('agent')
  })

  it('does not duplicate cards on repeat reconcile', async () => {
    await reconcileInboxItems({ workspaceId, userId: ownerUserId })
    const items = await reconcileInboxItems({
      workspaceId,
      userId: ownerUserId,
    })
    expect(
      items.filter((item) => item.id === `brain_proposal:${proposalId}`),
    ).toHaveLength(1)
    expect(
      items.filter((item) => item.id === `wp_review:${workProductId}`),
    ).toHaveLength(1)
  })

  it('leaves event-driven cards reconcile does not own alone', async () => {
    await testDb.db.insert(schema.inboxItem).values({
      id: randomUUID(),
      workspaceId,
      recipientType: 'member',
      recipientId: ownerUserId,
      itemKey: `connector_needed:${issueId}:slack`,
      type: 'connector_needed',
      severity: 'action_required',
      title: 'Connect Slack to continue',
      body: 'Slack is not connected.',
      activityAt: new Date(),
    })
    await reconcileInboxItems({ workspaceId, userId: ownerUserId })
    const rows = await testDb.db
      .select()
      .from(schema.inboxItem)
      .where(
        and(
          eq(schema.inboxItem.workspaceId, workspaceId),
          eq(schema.inboxItem.recipientId, ownerUserId),
        ),
      )
    expect(
      rows.filter(
        (row) => row.itemKey.startsWith('connector_needed:') && !row.archived,
      ),
    ).toHaveLength(1)
  })
})
