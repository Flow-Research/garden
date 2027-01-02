import { createHash } from 'node:crypto'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'
import { Cause, Effect, Exit } from 'effect'
import { HttpClientError } from 'effect/unstable/http'
import type { BrainShape } from '@garden/brain/services/brain'
import { EmbedError, HelixError, WriteConflict } from '@garden/brain/errors'
import { decisionNotesFileId } from '@garden/brain/services/write-back'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { archiveInboxItemsByKey } from '@garden/db/inbox'
import { lockNotesFile } from '@garden/db/runtime'
import { schema, type Db } from '@/lib/server/db'
import { failureFields } from '../meeting-source/failure-fields'
import {
  DeletedDecisionLinks,
  decisionWasPublished,
  dispatchPublication,
  publishers,
} from './publishers'

type PublishInput = {
  db: Db
  brain: BrainShape
  jobId: string
  leaseToken: string
}

const retryable = (error: unknown) =>
  error instanceof WriteConflict ||
  error instanceof EmbedError ||
  (error instanceof HelixError &&
    (error.status === 408 ||
      error.status === 429 ||
      (error.status !== undefined && error.status >= 500) ||
      Cause.isTimeoutError(error.cause) ||
      (HttpClientError.isHttpClientError(error.cause) &&
        // HelixClient reads response.text before parsing JSON and validating
        // its shape. Only the body read produces an HTTP DecodeError here.
        (error.cause.reason._tag === 'TransportError' ||
          error.cause.reason._tag === 'DecodeError'))))

/** Holds the claimed row until publication and both ledger updates commit. */
export const publishApprovedProposal = async ({
  db,
  brain,
  jobId,
  leaseToken,
}: PublishInput) =>
  db.transaction(async (tx) => {
    const job = schema.brainPublishJob
    const proposals = schema.brainWriteProposal
    // Reconciliation takes the file lock before retiring jobs. Take locks
    // in the same order, then recheck eligibility after any wait.
    const [source] = await tx
      .select({
        workspaceId: job.workspaceId,
        key: proposals.sourceDocumentKey,
      })
      .from(job)
      .innerJoin(proposals, eq(job.proposalId, proposals.id))
      .where(and(eq(job.id, jobId), eq(job.leaseToken, leaseToken)))
    if (!source) return 'skipped' as const
    if (source.key)
      await lockNotesFile(
        tx,
        source.workspaceId,
        decisionNotesFileId(source.key),
      )

    const [row] = await tx
      .select({
        proposal: proposals,
        operationKey: job.operationKey,
        attempts: job.attempts,
        approvedVersion: job.approvedVersion,
      })
      .from(job)
      .innerJoin(
        proposals,
        and(
          eq(job.proposalId, proposals.id),
          eq(job.workspaceId, proposals.workspaceId),
        ),
      )
      .where(
        and(
          eq(job.id, jobId),
          eq(job.status, 'pending'),
          eq(job.leaseToken, leaseToken),
          gt(job.leaseUntil, sql`now()`),
          eq(proposals.reviewVersion, job.approvedVersion),
          inArray(proposals.status, ['approved', 'superseded']),
          eq(proposals.approvedVersion, job.approvedVersion),
        ),
      )
      .for('update', { of: job })
    if (!row) return 'skipped' as const
    const { proposal } = row
    const { workspaceId, decidedBy, decidedAt } = proposal
    const [membership] = decidedBy
      ? await tx
          .select({ id: schema.member.id })
          .from(schema.member)
          .where(
            and(
              eq(schema.member.organizationId, workspaceId),
              eq(schema.member.userId, decidedBy),
            ),
          )
          .for('share')
      : []
    const teamIds =
      decidedBy && membership
        ? await loadBrainViewerTeamIds(tx, { workspaceId, userId: decidedBy })
        : []
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        // A lost response or a rolled-back transaction can leave an indexed
        // decision behind. A retired job may only confirm that earlier write.
        if (
          proposal.proposalType === 'decision' &&
          row.attempts > 1 &&
          (yield* decisionWasPublished(brain, proposal))
        )
          return
        if (proposal.status !== 'approved')
          return yield* Effect.fail(new Error('Decision was superseded'))
        if (!membership || !decidedBy || !decidedAt)
          return yield* Effect.fail(new Error('The approver is unavailable'))
        if (proposal.proposalType === 'knowledge')
          return yield* Effect.fail(
            new Error('Knowledge has no meeting publisher'),
          )
        const viewer = { userId: decidedBy, teamIds: new Set(teamIds) }
        return yield* dispatchPublication(publishers, {
          db: tx,
          brain,
          viewer,
          proposal: { ...proposal, proposalType: proposal.proposalType },
          operationKey: row.operationKey,
          decidedBy,
          decidedAt,
          approvedVersion: row.approvedVersion,
        })
      }),
    )
    const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    const correction =
      failure instanceof DeletedDecisionLinks ? failure : undefined
    const retry = retryable(failure)
    const published = Exit.isSuccess(exit)
    if (failure) {
      console.warn(
        JSON.stringify({
          event: 'brain_proposal_publish_failed',
          jobId,
          proposalId: proposal.id,
          attempt: row.attempts,
          willRetry: retry,
          ...failureFields(failure),
        }),
      )
    }
    await tx
      .update(job)
      .set({
        status: published ? 'published' : retry ? 'pending' : 'failed',
        lastError: published
          ? null
          : retry
            ? 'Temporary publication failure'
            : 'Proposal or source unavailable',
        completedAt: published ? new Date() : null,
        leaseToken: null,
        leaseUntil: null,
        ...(retry ? { nextAttemptAt: sql`now() + interval '5 minutes'` } : {}),
      })
      .where(and(eq(job.id, jobId), eq(job.leaseToken, leaseToken)))
    await tx
      .update(proposals)
      .set(
        published
          ? { status: 'approved', publishStatus: 'published' }
          : correction
            ? { status: 'superseded', publishStatus: 'failed' }
            : { publishStatus: 'failed' },
      )
      .where(eq(proposals.id, proposal.id))
    if (correction) {
      const operationKey = `corrected-decision:${proposal.id}`
      await tx.insert(proposals).values({
        workspaceId,
        runId: proposal.runId,
        operationKey,
        claimHash: createHash('sha256').update(operationKey).digest('hex'),
        proposalType: 'decision',
        claim: proposal.claim,
        kind: proposal.kind,
        confidence: proposal.confidence,
        scope: proposal.scope,
        evidence: proposal.evidence,
        sourceMeetingItemId: proposal.sourceMeetingItemId,
        sourceDocumentKey: proposal.sourceDocumentKey,
        sourceDocumentRevision: proposal.sourceDocumentRevision,
        supportingPassage: proposal.supportingPassage,
        assignedReviewerId: proposal.assignedReviewerId,
        links: correction.links,
        similarToProposalId: proposal.similarToProposalId,
      })
    }
    if (published || correction)
      await archiveInboxItemsByKey({
        db: tx,
        workspaceId,
        itemKeys: [`brain_proposal:${proposal.id}`],
      })
    return published ? ('published' as const) : ('failed' as const)
  })
