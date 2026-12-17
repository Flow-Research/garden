import { and, eq } from 'drizzle-orm'
import { Effect, Exit, Cause, Result as EffectResult } from 'effect'
import type { BrainShape } from '@garden/brain/services/brain'
import { ItemId, Kind, WorkspaceId } from '@garden/brain/domain'
import { schema, type Db } from '@/lib/server/db'

const DECISION_EDGES = [
  ['DECIDED_IN', 'sourceMeetingItemId'],
  ['DECIDED_BY', 'decidedByItemId'],
  ['ABOUT', 'aboutProjectItemId'],
] as const

type PublishInput = {
  db: Db
  brain: BrainShape
  jobId: string
}

/** Publishes one approved decision and its links; retries reuse its canonical item. */
export const publishBrainDecision = async ({
  db,
  brain,
  jobId,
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
      ),
    )
    .limit(1)

  if (job === undefined) return 'skipped'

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
  const canCleanupCanonical =
    EffectResult.isSuccess(existingResult) && existingResult.success === null
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const source = yield* brain.read(
        ItemId.make(job.proposal.sourceMeetingItemId ?? ''),
        WorkspaceId.make(job.proposal.workspaceId),
        {
          userId: reviewerId,
          teamIds: new Set(reviewerTeams.map(({ teamId }) => teamId)),
        },
      )
      if (
        source === null ||
        source.type !== 'meeting' ||
        source.scope === undefined
      ) {
        return yield* Effect.fail(
          new Error('approved decision source is unavailable'),
        )
      }
      const decision = yield* brain.addText({
        tenantId: WorkspaceId.make(job.proposal.workspaceId),
        label: job.proposal.claim.slice(0, 80),
        body: job.proposal.claim,
        kind: Kind.make('decision'),
        scope: source.scope,
        canonical: {
          type: 'brain_write_proposal',
          value: job.proposal.id,
        },
        actor,
      })

      for (const [edge, field] of DECISION_EDGES) {
        const target =
          field === 'sourceMeetingItemId'
            ? job.proposal.sourceMeetingItemId
            : links?.[field]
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
    if (canCleanupCanonical) {
      await Effect.runPromise(
        Effect.result(
          brain.deleteItemByKey({
            tenantId: WorkspaceId.make(job.proposal.workspaceId),
            canonicalValue: job.proposal.id,
          }),
        ),
      )
    }
    await db
      .update(schema.brainPublishJob)
      .set({ status: 'failed', lastError: String(message) })
      .where(eq(schema.brainPublishJob.id, jobId))
    await db
      .update(schema.brainWriteProposal)
      .set({ publishStatus: 'failed' })
      .where(eq(schema.brainWriteProposal.id, job.proposal.id))
    return 'skipped'
  }

  await db.transaction(async (tx) => {
    await tx
      .update(schema.brainPublishJob)
      .set({ status: 'published', completedAt: new Date(), lastError: null })
      .where(eq(schema.brainPublishJob.id, jobId))
    await tx
      .update(schema.brainWriteProposal)
      .set({ publishStatus: 'published' })
      .where(eq(schema.brainWriteProposal.id, job.proposal.id))
  })
  return 'published'
}
