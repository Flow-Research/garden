import { and, eq, sql } from 'drizzle-orm'
import { Effect, Exit, Cause, Result as EffectResult } from 'effect'
import type { BrainShape } from '@garden/brain/services/brain'
import { ItemId, Kind, WorkspaceId } from '@garden/brain/domain'
import { schema, type Db } from '@/lib/server/db'
import { readMeetingDecisionSource } from './decision-source'

const DECISION_EDGES = [
  ['DECIDED_IN', 'sourceMeetingItemId'],
  ['DECIDED_BY', 'decidedByItemId'],
  ['ABOUT', 'aboutProjectItemId'],
] as const

type PublishInput = {
  db: Db
  brain: BrainShape
  jobId: string
  leaseToken: string
}

/** Publishes one approved decision and its links; retries reuse its canonical item. */
export const publishBrainDecision = async ({
  db,
  brain,
  jobId,
  leaseToken,
}: PublishInput): Promise<'published' | 'skipped'> => {
  const [job] = await db
    .select({
      job: schema.brainPublishJob,
      proposal: schema.brainWriteProposal,
    })
    .from(schema.brainPublishJob)
    .innerJoin(
      schema.brainWriteProposal,
      eq(schema.brainPublishJob.proposalId, schema.brainWriteProposal.id),
    )
    .where(
      and(
        eq(schema.brainPublishJob.id, jobId),
        eq(schema.brainPublishJob.status, 'pending'),
        eq(schema.brainWriteProposal.proposalType, 'decision'),
        eq(schema.brainWriteProposal.status, 'approved'),
        eq(
          schema.brainWriteProposal.approvedVersion,
          schema.brainPublishJob.approvedVersion,
        ),
        eq(schema.brainPublishJob.leaseToken, leaseToken),
      ),
    )
    .limit(1)

  if (job === undefined) return 'skipped'
  const sourceMeetingItemId = job.proposal.sourceMeetingItemId
  const sourceDocumentKey = job.proposal.sourceDocumentKey
  const sourceDocumentRevision = job.proposal.sourceDocumentRevision
  const supportingPassage = job.proposal.supportingPassage
  if (
    sourceMeetingItemId === null ||
    sourceDocumentKey === null ||
    sourceDocumentRevision === null ||
    supportingPassage === null
  )
    return 'skipped'

  const reviewerId = job.proposal.assignedReviewerId
  if (reviewerId === null) return 'skipped'
  const reviewerTeams = await db
    .select({ teamId: schema.teamMember.teamId })
    .from(schema.teamMember)
    .where(
      and(
        eq(schema.teamMember.workspaceId, job.proposal.workspaceId),
        eq(schema.teamMember.userId, reviewerId),
      ),
    )

  const links = job.proposal.links
  const actor = {
    _tag: 'Human' as const,
    userId: job.proposal.decidedBy ?? 'unknown',
  }
  const existingResult = await Effect.runPromise(
    Effect.result(
      brain.readNoteByCanonicalKey({
        tenantId: WorkspaceId.make(job.proposal.workspaceId),
        key: job.proposal.id,
        type: 'decision',
      }),
    ),
  )
  if (EffectResult.isFailure(existingResult)) return 'skipped'
  const canCleanupCanonical = existingResult.success === null
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const source = yield* readMeetingDecisionSource({
        brain,
        workspaceId: job.proposal.workspaceId,
        meetingId: sourceMeetingItemId,
        documentKey: sourceDocumentKey,
        documentRevision: sourceDocumentRevision,
        supportingPassage,
        viewer: {
          userId: reviewerId,
          teamIds: new Set(reviewerTeams.map(({ teamId }) => teamId)),
        },
      })
      const linkTargets = [
        { id: links?.decidedByItemId, type: 'person' },
        { id: links?.aboutProjectItemId, type: 'project' },
      ] as const
      for (const target of linkTargets) {
        if (target.id === null || target.id === undefined) continue
        const item = yield* brain.read(
          ItemId.make(target.id),
          WorkspaceId.make(job.proposal.workspaceId),
          {
            userId: reviewerId,
            teamIds: new Set(reviewerTeams.map(({ teamId }) => teamId)),
          },
        )
        if (item === null || item.type !== target.type) {
          return yield* Effect.fail(
            new Error(`approved decision ${target.type} link is unavailable`),
          )
        }
      }
      const decision = yield* brain.addText({
        tenantId: WorkspaceId.make(job.proposal.workspaceId),
        label: job.proposal.claim.slice(0, 80),
        body: job.proposal.claim,
        kind: Kind.make('decision'),
        type: 'decision',
        scope: source.scope,
        canonical: {
          type: 'brain_write_proposal',
          value: job.proposal.id,
        },
        actor,
      })

      for (const [edge, field] of DECISION_EDGES) {
        const target =
          field === 'sourceMeetingItemId' ? sourceMeetingItemId : links?.[field]
        if (target !== null && target !== undefined) {
          yield* brain.linkItems({
            tenantId: WorkspaceId.make(job.proposal.workspaceId),
            from: decision.id,
            to: ItemId.make(target),
            edge,
            actor,
          })
        }
      }
    }),
  )

  if (Exit.isFailure(exit)) {
    const message = Cause.squash(exit.cause)
    const [heldJob] = await db
      .select({ id: schema.brainPublishJob.id })
      .from(schema.brainPublishJob)
      .where(
        and(
          eq(schema.brainPublishJob.id, jobId),
          eq(schema.brainPublishJob.leaseToken, leaseToken),
          eq(schema.brainPublishJob.status, 'pending'),
        ),
      )
      .limit(1)
    if (canCleanupCanonical && heldJob !== undefined) {
      await Effect.runPromise(
        Effect.result(
          brain.deleteItemByKey({
            tenantId: WorkspaceId.make(job.proposal.workspaceId),
            canonicalValue: job.proposal.id,
          }),
        ),
      )
    }
    const [failedJob] = await db
      .update(schema.brainPublishJob)
      .set({ status: 'failed', lastError: String(message) })
      .where(
        and(
          eq(schema.brainPublishJob.id, jobId),
          eq(schema.brainPublishJob.leaseToken, leaseToken),
          eq(schema.brainPublishJob.status, 'pending'),
        ),
      )
      .returning({ id: schema.brainPublishJob.id })
    if (failedJob !== undefined) {
      await db
        .update(schema.brainWriteProposal)
        .set({ publishStatus: 'failed' })
        .where(
          and(
            eq(schema.brainWriteProposal.id, job.proposal.id),
            sql`exists (
              select 1 from ${schema.brainPublishJob} as publish_job
              where publish_job.id = ${jobId}
                and publish_job.lease_token = ${leaseToken}
                and publish_job.status = 'failed'
            )`,
          ),
        )
    }
    return 'skipped'
  }

  const published = await db.transaction(async (tx) => {
    const [publishedJob] = await tx
      .update(schema.brainPublishJob)
      .set({ status: 'published', completedAt: new Date(), lastError: null })
      .where(
        and(
          eq(schema.brainPublishJob.id, jobId),
          eq(schema.brainPublishJob.leaseToken, leaseToken),
          eq(schema.brainPublishJob.status, 'pending'),
        ),
      )
      .returning({ id: schema.brainPublishJob.id })
    if (publishedJob === undefined) return false
    await tx
      .update(schema.brainWriteProposal)
      .set({ publishStatus: 'published' })
      .where(
        and(
          eq(schema.brainWriteProposal.id, job.proposal.id),
          sql`exists (
            select 1 from ${schema.brainPublishJob} as publish_job
            where publish_job.id = ${jobId}
              and publish_job.lease_token = ${leaseToken}
              and publish_job.status = 'published'
          )`,
        ),
      )
    return true
  })
  return published ? 'published' : 'skipped'
}
