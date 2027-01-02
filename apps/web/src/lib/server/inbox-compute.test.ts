import { Effect } from 'effect'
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
  computeNeedsYouCounts,
  reconcileInboxItems,
} from './inbox-compute'

vi.mock('./env', () => ({ appEnv: { HELIX_URL: 'http://localhost:6968' } }))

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
        title: 'Share meeting notes',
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
      expect(card.title).toBe('Share meeting notes')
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
    // Needs you counts the whole Inbox, past the 100 cards the list loads.
    expect(await computeNeedsYouCounts(reviewer)).toMatchObject({
      total: requests.length,
      groups: { notes: requests.length },
    })
  })

  it('counts Needs you by thread, read or unread, not by severity', async () => {
    const workspaceId = randomUUID()
    await testDb.db
      .insert(schema.organization)
      .values({ id: workspaceId, name: 'Counts', slug: workspaceId })
    await testDb.db.insert(schema.member).values({
      id: randomUUID(),
      organizationId: workspaceId,
      userId: ownerUserId,
      role: 'owner',
    })
    const card = (
      type: string,
      changes: Partial<typeof schema.inboxItem.$inferInsert> = {},
    ) => ({
      id: randomUUID(),
      workspaceId,
      recipientType: 'member' as const,
      recipientId: ownerUserId,
      itemKey: `${type}:${randomUUID()}`,
      type,
      severity: 'action_required' as const,
      title: type,
      activityAt: new Date(),
      ...changes,
    })
    await testDb.db
      .insert(schema.inboxItem)
      .values([
        card('review_requested', { read: true }),
        card('review_requested'),
        card('review_requested', { archived: true }),
        card('mentioned'),
        card('connector_needed'),
      ])
    expect(
      await computeNeedsYouCounts({ workspaceId, userId: ownerUserId }),
    ).toEqual({
      total: 2,
      groups: {
        questions: 0,
        approvals: 2,
        decisions: 0,
        work: 0,
        notes: 0,
      },
    })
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
    ).toMatchObject({ title: 'Share meeting notes' })
    await reconcileInboxItems(reviewer)
    expect(await cards()).toEqual(first)
  })

  it('scopes before limiting and keeps decision cards private without source access', async (test) => {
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
    await testDb.db.insert(schema.brainWriteProposal).values([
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
    const card = cards.find((item) => item.id === key)
    expect(card).toMatchObject({
      title: 'Review a decision from a meeting',
      body: null,
    })
    expect(JSON.stringify(card)).not.toContain(decision.claim)
    expect(JSON.stringify(card)).not.toContain(decision.supportingPassage)
    expect(JSON.stringify(card)).not.toContain('Planning')
    const [stored] = await testDb.db
      .select()
      .from(schema.inboxItem)
      .where(eq(schema.inboxItem.itemKey, key))
    expect(stored?.body).toBeNull()
    expect(JSON.stringify(stored)).not.toContain(decision.claim)
    expect(JSON.stringify(stored)).not.toContain(decision.supportingPassage)
    expect(JSON.stringify(stored)).not.toContain('Planning')
    const before = await computeInboxUnreadCount(reviewer)
    mockSource.mockReturnValue(Effect.fail(new Error('revoked')))
    expect(
      (await computeInboxItems(reviewer)).some((item) => item.id === key),
    ).toBe(true)
    expect(await computeInboxUnreadCount(reviewer)).toBe(before)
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

  const decisionWorkspace = async () => {
    const workspaceId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Decision inbox',
      slug: `decision-inbox-${workspaceId}`,
    })
    await testDb.db.insert(schema.member).values({
      id: randomUUID(),
      organizationId: workspaceId,
      userId: ownerUserId,
      role: 'owner',
    })
    return { workspaceId, userId: ownerUserId }
  }

  const liveDecisionSource = () =>
    Effect.succeed({
      meeting: { id: 'meeting', label: 'Planning' },
      scope: { kind: 'org' as const },
    })

  it('keeps decision cards private and shows publish state', async () => {
    const { workspaceId } = await decisionWorkspace()
    const userId = randomUUID()
    await testDb.db
      .insert(schema.user)
      .values({ id: userId, email: `${userId}@example.com` })
    await testDb.db.insert(schema.member).values({
      id: randomUUID(),
      organizationId: workspaceId,
      userId,
      role: 'member',
    })
    const id = randomUUID()
    const decidedAt = new Date('2026-12-21T13:30:00Z')
    await testDb.db.insert(schema.brainWriteProposal).values({
      id,
      workspaceId,
      runId: 'run',
      claimHash: id,
      operationKey: id,
      claim: 'PRIVATE DECISION CLAIM',
      kind: 'decision',
      proposalType: 'decision',
      scope: { kind: 'org' },
      confidence: 1,
      assignedReviewerId: userId,
      sourceMeetingItemId: 'meeting',
      sourceDocumentKey: 'gdrive:file',
      sourceDocumentRevision: 'r1',
      supportingPassage: 'PRIVATE SUPPORTING PASSAGE',
      status: 'approved',
      approvedVersion: 0,
      publishStatus: 'pending',
      decidedBy: userId,
      decidedAt,
    })
    mockSource.mockReturnValue(liveDecisionSource())
    for (const publishStatus of ['pending', 'failed'] as const) {
      if (publishStatus === 'failed') {
        await testDb.db
          .update(schema.user)
          .set({ name: '   ' })
          .where(eq(schema.user.id, userId))
        await testDb.db
          .update(schema.brainWriteProposal)
          .set({ publishStatus })
          .where(eq(schema.brainWriteProposal.id, id))
      }
      const cards = await reconcileInboxItems({ workspaceId, userId })
      const card = cards.find((item) => item.id === `brain_proposal:${id}`)
      expect(card).toMatchObject({
        title: 'Review a decision from a meeting',
        body: null,
        details: { proposal_type: 'decision', publish_status: publishStatus },
      })
      const [stored] = await testDb.db
        .select()
        .from(schema.inboxItem)
        .where(eq(schema.inboxItem.itemKey, `brain_proposal:${id}`))
      expect(JSON.stringify({ card, stored })).not.toContain(
        'PRIVATE DECISION CLAIM',
      )
      expect(JSON.stringify({ card, stored })).not.toContain(
        'PRIVATE SUPPORTING PASSAGE',
      )
      expect(JSON.stringify({ card, stored })).not.toContain('Planning')
      expect(JSON.stringify({ card, stored })).not.toContain('decided_by_label')
    }
  })

  it('blocks single and bulk archive of active decisions until publication succeeds', async () => {
    const { workspaceId, userId } = await decisionWorkspace()
    const id = randomUUID()
    const key = `brain_proposal:${id}`
    const reviewer = { workspaceId, userId }
    await testDb.db.insert(schema.brainWriteProposal).values({
      workspaceId,
      id,
      runId: 'run',
      claimHash: id,
      operationKey: id,
      claim: 'Approve the launch',
      kind: 'decision',
      proposalType: 'decision',
      scope: { kind: 'org' },
      confidence: 1,
      supportingPassage: 'Ship on Friday.',
      sourceMeetingItemId: 'meeting',
      sourceDocumentKey: 'gdrive:file',
      sourceDocumentRevision: 'r1',
      assignedReviewerId: userId,
      status: 'pending',
    })
    const insertConnector = async () => {
      const connectorKey = `connector_needed:${randomUUID()}:slack`
      await testDb.db.insert(schema.inboxItem).values({
        id: randomUUID(),
        workspaceId,
        recipientType: 'member',
        recipientId: userId,
        itemKey: connectorKey,
        type: 'connector_needed',
        severity: 'action_required',
        title: 'Connect Slack',
        activityAt: new Date(),
      })
      return connectorKey
    }
    await insertConnector()
    mockSource.mockReset()
    mockSource.mockReturnValue(liveDecisionSource())
    await reconcileInboxItems(reviewer)

    expect(await archiveInboxThread({ ...reviewer, itemKey: key })).toBe(
      'decision_required',
    )
    expect(await archiveAllVisible(reviewer)).toBe(1)
    expect(
      (await computeInboxItems(reviewer)).some((item) => item.id === key),
    ).toBe(true)

    const decidedAt = new Date('2026-12-21T13:30:00Z')
    for (const publishStatus of ['pending', 'failed'] as const) {
      await testDb.db
        .update(schema.brainWriteProposal)
        .set({
          status: 'approved',
          publishStatus,
          decidedBy: userId,
          decidedAt,
        })
        .where(eq(schema.brainWriteProposal.id, id))
      await reconcileInboxItems(reviewer)
      expect(await archiveInboxThread({ ...reviewer, itemKey: key })).toBe(
        'decision_required',
      )
      await insertConnector()
      expect(await archiveAllVisible(reviewer)).toBe(1)
      expect(
        (await computeInboxItems(reviewer)).find((item) => item.id === key)
          ?.details,
      ).toMatchObject({ publish_status: publishStatus })
    }

    // A stale client cannot leave an active decision archived.
    await testDb.db
      .update(schema.inboxItem)
      .set({ archived: true })
      .where(
        and(
          eq(schema.inboxItem.workspaceId, workspaceId),
          eq(schema.inboxItem.recipientId, userId),
          eq(schema.inboxItem.itemKey, key),
        ),
      )
    expect(
      (await computeInboxItems(reviewer)).some((item) => item.id === key),
    ).toBe(false)
    expect(
      (await reconcileInboxItems(reviewer)).some((item) => item.id === key),
    ).toBe(true)

    await testDb.db
      .update(schema.brainWriteProposal)
      .set({ status: 'approved', publishStatus: 'published' })
      .where(eq(schema.brainWriteProposal.id, id))
    expect(await archiveInboxThread({ ...reviewer, itemKey: key })).toBe(
      'updated',
    )
    const [card] = await testDb.db
      .select()
      .from(schema.inboxItem)
      .where(
        and(
          eq(schema.inboxItem.workspaceId, workspaceId),
          eq(schema.inboxItem.recipientId, userId),
          eq(schema.inboxItem.itemKey, key),
        ),
      )
    expect(card?.archived).toBe(true)
  })

  it('creates missing cards and keeps existing cards beyond the 100 newest proposals', async () => {
    const { workspaceId, userId } = await decisionWorkspace()
    const missingId = randomUUID()
    const knowledgeId = randomUUID()
    const oldestId = randomUUID()
    const makeDecision = (id: string, createdAt: Date) => ({
      workspaceId,
      id,
      runId: 'run',
      claimHash: id,
      operationKey: id,
      claim: `Decision ${id}`,
      kind: 'decision',
      proposalType: 'decision' as const,
      scope: { kind: 'org' as const },
      confidence: 1,
      supportingPassage: 'Ship on Friday.',
      sourceMeetingItemId: 'meeting',
      sourceDocumentKey: 'gdrive:file',
      sourceDocumentRevision: 'r1',
      assignedReviewerId: userId,
      status: 'pending' as const,
      createdAt,
    })
    const oldestKey = `brain_proposal:${oldestId}`
    await testDb.db.insert(schema.brainWriteProposal).values([
      {
        ...makeDecision(knowledgeId, new Date('2026-01-02T00:00:00.000Z')),
        kind: 'fact',
        proposalType: 'knowledge' as const,
      },
      makeDecision(missingId, new Date('2026-01-02T00:00:00.000Z')),
      {
        ...makeDecision(oldestId, new Date('2026-01-01T00:00:00.000Z')),
        status: 'approved' as const,
        publishStatus: 'failed' as const,
      },
      ...Array.from({ length: 100 }, () =>
        makeDecision(randomUUID(), new Date('2026-06-01T00:00:00.000Z')),
      ),
    ])
    await testDb.db.insert(schema.inboxItem).values({
      id: randomUUID(),
      workspaceId,
      recipientType: 'member',
      recipientId: userId,
      itemKey: oldestKey,
      type: 'brain_proposal',
      severity: 'action_required',
      title: 'Review decision',
      details: { proposal_type: 'decision', proposal_id: oldestId },
      activityAt: new Date('2026-01-01T00:00:00.000Z'),
      read: false,
      archived: false,
    })
    mockSource.mockReset()
    mockSource.mockReturnValue(liveDecisionSource())

    await reconcileInboxItems({ workspaceId, userId })
    const [card] = await testDb.db
      .select()
      .from(schema.inboxItem)
      .where(
        and(
          eq(schema.inboxItem.workspaceId, workspaceId),
          eq(schema.inboxItem.recipientId, userId),
          eq(schema.inboxItem.itemKey, oldestKey),
        ),
      )
    expect(card).toMatchObject({ read: false, archived: false })
    const items = await computeInboxItems({ workspaceId, userId, limit: 200 })
    expect(items.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        oldestKey,
        `brain_proposal:${missingId}`,
        `brain_proposal:${knowledgeId}`,
      ]),
    )
    // Knowledge shares the decisions group, and the count goes past the list.
    expect(await computeNeedsYouCounts({ workspaceId, userId })).toMatchObject({
      total: 103,
      groups: { decisions: 103 },
    })
  })

  it('keeps decision cards in the visible list even when source access is unavailable', async () => {
    const { workspaceId, userId } = await decisionWorkspace()
    const base = Date.now()
    const decisions = Array.from({ length: 100 }, (_, index) => {
      const id = randomUUID()
      return {
        id,
        proposal: {
          workspaceId,
          id,
          runId: 'run',
          claimHash: id,
          operationKey: id,
          claim: `Decision ${index}`,
          kind: 'decision',
          proposalType: 'decision' as const,
          scope: { kind: 'org' as const },
          confidence: 1,
          supportingPassage: 'Ship on Friday.',
          sourceMeetingItemId: 'meeting',
          sourceDocumentKey: 'gdrive:file',
          sourceDocumentRevision: 'r1',
          assignedReviewerId: userId,
          status: 'pending' as const,
          createdAt: new Date(base + index * 1000),
        },
        card: {
          id: randomUUID(),
          workspaceId,
          recipientType: 'member',
          recipientId: userId,
          itemKey: `brain_proposal:${id}`,
          type: 'brain_proposal',
          severity: 'action_required',
          title: 'Review decision',
          details: { proposal_type: 'decision', proposal_id: id },
          activityAt: new Date(base + 100_000 + index * 1000),
        },
      }
    })
    await testDb.db
      .insert(schema.brainWriteProposal)
      .values(decisions.map((decision) => decision.proposal))
    await testDb.db
      .insert(schema.inboxItem)
      .values(decisions.map((decision) => decision.card))
    const connectorKey = `connector_needed:${randomUUID()}:slack`
    await testDb.db.insert(schema.inboxItem).values({
      id: randomUUID(),
      workspaceId,
      recipientType: 'member',
      recipientId: userId,
      itemKey: connectorKey,
      type: 'connector_needed',
      severity: 'action_required',
      title: 'Connect Slack',
      activityAt: new Date(base - 1000),
    })
    mockSource.mockReset()
    mockSource.mockReturnValue(Effect.fail(new Error('revoked')))

    const items = await computeInboxItems({ workspaceId, userId, limit: 200 })
    expect(items.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        connectorKey,
        ...decisions.map(({ proposal }) => `brain_proposal:${proposal.id}`),
      ]),
    )
  })
})
