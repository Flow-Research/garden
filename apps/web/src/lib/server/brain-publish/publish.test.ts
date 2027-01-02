import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { eq } from 'drizzle-orm'
import { HelixError } from '@garden/brain/errors'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import type { BrainShape } from '@garden/brain/services/brain'
import { publishApprovedProposal } from './publish'

const mocks = vi.hoisted(() => ({ dispatchPublication: vi.fn() }))

vi.mock('./publishers', () => ({
  DeletedDecisionLinks: class DeletedDecisionLinks {},
  decisionWasPublished: () => Effect.succeed(false),
  dispatchPublication: mocks.dispatchPublication,
  publishers: {},
}))

describe('publishApprovedProposal logging', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  }, 120_000)

  it('logs failure fields without proposal text or provider messages', async () => {
    const workspaceId = randomUUID()
    const reviewerId = randomUUID()
    const proposalId = randomUUID()
    const jobId = randomUUID()
    const leaseToken = randomUUID()
    const decidedAt = new Date()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Publish logging workspace',
      slug: `publish-logging-${workspaceId}`,
    })
    await testDb.db.insert(schema.user).values({
      id: reviewerId,
      email: `${reviewerId}@example.com`,
      name: 'Private Reviewer Name',
    })
    await testDb.db.insert(schema.member).values({
      id: randomUUID(),
      organizationId: workspaceId,
      userId: reviewerId,
      role: 'owner',
    })
    await testDb.db.insert(schema.brainWriteProposal).values({
      id: proposalId,
      workspaceId,
      runId: 'run',
      operationKey: `proposal-${proposalId}`,
      claimHash: proposalId,
      claim: 'PRIVATE DECISION CLAIM',
      kind: 'decision',
      proposalType: 'decision',
      confidence: 1,
      scope: { kind: 'org' },
      sourceMeetingItemId: 'private-meeting-id',
      sourceDocumentRevision: 'revision',
      supportingPassage: 'PRIVATE SUPPORTING PASSAGE',
      assignedReviewerId: reviewerId,
      status: 'approved',
      reviewVersion: 0,
      approvedVersion: 0,
      publishStatus: 'pending',
      decidedBy: reviewerId,
      decidedAt,
    })
    await testDb.db.insert(schema.brainPublishJob).values({
      id: jobId,
      workspaceId,
      proposalId,
      operationKey: `job-${jobId}`,
      approvedVersion: 0,
      attempts: 3,
      leaseToken,
      leaseUntil: new Date(Date.now() + 60_000),
    })
    mocks.dispatchPublication.mockReturnValue(
      Effect.fail(
        new HelixError({
          message: 'Provider returned PRIVATE PROVIDER DETAILS',
          status: 503,
        }),
      ),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(
      publishApprovedProposal({
        db: testDb.db,
        brain: {} as BrainShape,
        jobId,
        leaseToken,
      }),
    ).resolves.toBe('failed')

    expect(warn).toHaveBeenCalledTimes(1)
    const event = JSON.parse(String(warn.mock.calls[0]?.[0])) as Record<
      string,
      unknown
    >
    expect(event).toMatchObject({
      event: 'brain_proposal_publish_failed',
      jobId,
      proposalId,
      attempt: 3,
      willRetry: true,
      errors: ['HelixError: 503'],
    })
    const serialized = JSON.stringify(event)
    for (const privateValue of [
      'PRIVATE DECISION CLAIM',
      'PRIVATE SUPPORTING PASSAGE',
      'PRIVATE PROVIDER DETAILS',
      'Private Reviewer Name',
      'private-meeting-id',
    ])
      expect(serialized).not.toContain(privateValue)

    const [job] = await testDb.db
      .select()
      .from(schema.brainPublishJob)
      .where(eq(schema.brainPublishJob.id, jobId))
    expect(job?.lastError).toBe('Temporary publication failure')
    expect(job?.status).toBe('pending')
    warn.mockRestore()
  })
})
