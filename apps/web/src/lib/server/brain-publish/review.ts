import { and, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import { Effect, Result as EffectResult, type Layer } from 'effect'
import { Result } from 'better-result'
import { Brain } from '@garden/brain/services/brain'
import { decisionNotesFileId } from '@garden/brain/services/write-back'
import { archiveInboxItemsByKey } from '@garden/db/inbox'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { lockNotesFile } from '@garden/db/runtime'
import { schema, type Db } from '@/lib/server/db'
import { readProposalSource } from './decision-source'
import { publishers } from './publishers'

type Proposal = typeof schema.brainWriteProposal.$inferSelect
type MeetingReview = Proposal & { proposalType: keyof typeof publishers }

/** Use the same scope and reviewer predicate when reading an edit and claiming its version. */
export function pendingReviewWhere(
  input: Pick<MeetingReview, 'id' | 'workspaceId' | 'proposalType'> & {
    userId: string
  },
) {
  const proposals = schema.brainWriteProposal
  return and(
    eq(proposals.id, input.id),
    eq(proposals.workspaceId, input.workspaceId),
    eq(proposals.assignedReviewerId, input.userId),
    eq(proposals.proposalType, input.proposalType),
    eq(proposals.status, 'pending'),
  )
}

async function requeue(db: Db, row: MeetingReview, userId: string) {
  return db.transaction(async (tx) => {
    if (!row.sourceDocumentKey) return false
    await lockNotesFile(
      tx,
      row.workspaceId,
      decisionNotesFileId(row.sourceDocumentKey),
    )
    const proposals = schema.brainWriteProposal
    const [active] = await tx
      .select({ id: proposals.id })
      .from(proposals)
      .where(
        and(
          eq(proposals.id, row.id),
          eq(proposals.workspaceId, row.workspaceId),
          eq(proposals.proposalType, row.proposalType),
          eq(proposals.assignedReviewerId, userId),
          eq(proposals.decidedBy, userId),
          eq(proposals.reviewVersion, row.reviewVersion),
          eq(proposals.status, 'approved'),
          eq(proposals.approvedVersion, row.reviewVersion),
          eq(proposals.publishStatus, 'failed'),
        ),
      )
      .for('update')
    if (!active) return false
    const jobs = schema.brainPublishJob
    const [job] = await tx
      .update(jobs)
      .set({
        status: 'pending',
        nextAttemptAt: sql`now()`,
        lastError: null,
        leaseToken: null,
        leaseUntil: null,
      })
      .where(
        and(
          eq(jobs.workspaceId, row.workspaceId),
          eq(jobs.proposalId, row.id),
          eq(jobs.approvedVersion, row.reviewVersion),
          inArray(jobs.status, ['failed', 'pending']),
          or(isNull(jobs.leaseUntil), lte(jobs.leaseUntil, sql`now()`)),
        ),
      )
      .returning({ id: jobs.id })
    if (!job) return false
    await tx
      .update(proposals)
      .set({ publishStatus: 'pending' })
      .where(eq(proposals.id, active.id))
    return true
  })
}

const conflict = () =>
  Result.err({
    status: 409,
    message: 'Proposal changed. Review it again before resolving.',
  })

/** Authorize a meeting review, then claim its exact version or resume its existing publication. */
export async function resolveMeetingReview({
  db,
  row,
  layer,
  userId,
  action,
  reviewVersion,
}: {
  db: Db
  row: MeetingReview
  layer: Layer.Layer<Brain>
  userId: string
  action: 'approve' | 'reject'
  reviewVersion: number | undefined
}): Promise<
  Result<
    { status: 'approved_pending_publish' | 'rejected' },
    { status: number; message: string }
  >
> {
  if (row.assignedReviewerId !== userId)
    return Result.err({ status: 404, message: 'Proposal not found' })
  const retry =
    action === 'approve' &&
    row.status === 'approved' &&
    row.publishStatus === 'failed'
  if (
    reviewVersion !== row.reviewVersion ||
    (row.status !== 'pending' && !retry)
  )
    return conflict()
  const publisher = publishers[row.proposalType]
  if (!publisher) return conflict()
  const viewer = {
    userId,
    teamIds: new Set(
      await loadBrainViewerTeamIds(db, {
        workspaceId: row.workspaceId,
        userId,
      }),
    ),
  }
  const checked = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const brain = yield* Brain
      const source = yield* readProposalSource(db, brain, row, viewer)
      // A retry must reach the publisher to reconcile a lost save or a deleted link.
      if (action === 'approve' && !retry)
        return yield* Effect.result(
          publisher.validate({ db, brain, proposal: row, viewer, source }),
        )
      return EffectResult.succeed(undefined)
    }).pipe(Effect.provide(layer)),
  )
  if (checked._tag === 'Failure')
    return Result.err({
      status: 403,
      message: 'The source meeting notes changed or are unavailable',
    })
  if (EffectResult.isFailure(checked.value))
    return Result.err({
      status: 400,
      message: 'The proposal has invalid links or an unavailable destination.',
    })
  if (retry) {
    if (!(await requeue(db, row, userId))) return conflict()
    return Result.ok({ status: 'approved_pending_publish' as const })
  }
  const status = action === 'approve' ? 'approved' : 'rejected'
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(schema.brainWriteProposal)
      .set({
        status,
        decidedBy: userId,
        decidedAt: new Date(),
        ...(action === 'approve'
          ? {
              approvedVersion: row.reviewVersion,
              publishStatus: 'pending' as const,
            }
          : {}),
      })
      .where(
        and(
          pendingReviewWhere({
            workspaceId: row.workspaceId,
            userId,
            id: row.id,
            proposalType: row.proposalType,
          }),
          eq(schema.brainWriteProposal.reviewVersion, row.reviewVersion),
        ),
      )
      .returning({ id: schema.brainWriteProposal.id })

    if (updated === undefined) return conflict()
    if (action === 'approve') {
      await tx.insert(schema.brainPublishJob).values({
        workspaceId: row.workspaceId,
        proposalId: row.id,
        operationKey: `brain-${row.proposalType}:${row.id}`,
        approvedVersion: row.reviewVersion,
      })
    } else {
      await archiveInboxItemsByKey({
        db: tx,
        workspaceId: row.workspaceId,
        itemKeys: [`brain_proposal:${row.id}`],
      })
    }
    return Result.ok({
      status:
        action === 'approve'
          ? ('approved_pending_publish' as const)
          : ('rejected' as const),
    })
  })
}
