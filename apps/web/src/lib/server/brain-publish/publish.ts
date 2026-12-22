import { and, eq, gt, sql } from 'drizzle-orm'
import { Cause, DateTime, Effect, Exit } from 'effect'
import { HttpClientError } from 'effect/unstable/http'
import type { BrainShape } from '@garden/brain/services/brain'
import { ItemId, Kind, WorkspaceId } from '@garden/brain/domain'
import { EmbedError, HelixError, WriteConflict } from '@garden/brain/errors'
import { decisionNotesFileId } from '@garden/brain/services/write-back'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { archiveInboxItemsByKey } from '@garden/db/inbox'
import { lockNotesFile } from '@garden/db/runtime'
import { schema, type Db } from '@/lib/server/db'
import { checkDecisionLinks, readProposalSource } from './decision-source'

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
export const publishBrainDecision = async ({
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
      .select({ proposal: proposals })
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
          eq(proposals.proposalType, 'decision'),
          eq(proposals.status, 'approved'),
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
        if (!membership || !decidedBy || !decidedAt)
          return yield* Effect.fail(new Error('The approver is unavailable'))
        const viewer = { userId: decidedBy, teamIds: new Set(teamIds) }
        const source = yield* readProposalSource(brain, proposal, viewer)
        if (!source.meeting.revision)
          return yield* Effect.fail(
            new Error('Meeting revision is unavailable'),
          )
        yield* checkDecisionLinks(brain, proposal, viewer)
        const tenantId = WorkspaceId.make(workspaceId)
        const actor = { _tag: 'Human' as const, userId: decidedBy }
        const identity = {
          tenantId,
          kind: Kind.make('decision'),
          type: 'decision' as const,
          canonical: { type: 'brain_write_proposal', value: proposal.id },
        }
        // A retry reuses the linked node. The claim is written only by the
        // conditional final write, so a failed attempt needs no destructive cleanup.
        const decision = yield* brain.addItem(
          {
            ...identity,
            label: '',
            scope: { kind: 'user', userId: decidedBy },
            origin: { actor, at: DateTime.makeUnsafe(decidedAt) },
          },
          'return',
        )
        const decidedByItemId = proposal.links?.decidedByItemId ?? null
        const aboutProjectItemId = proposal.links?.aboutProjectItemId ?? null
        for (const [edge, target] of [
          ['DECIDED_IN', source.meeting.id],
          ['DECIDED_BY', decidedByItemId],
          ['ABOUT', aboutProjectItemId],
        ] as const) {
          if (target === null) continue
          yield* brain.linkItems({
            tenantId,
            from: decision.id,
            to: ItemId.make(target),
            edge,
            actor,
          })
        }
        yield* brain.addText({
          ...identity,
          actor,
          scope: source.scope,
          body: proposal.claim,
          label: proposal.claim.slice(0, 80),
          publishDecision: {
            id: decision.id,
            approvedAt: decidedAt,
            meetingId: source.meeting.id,
            meetingRevision: source.meeting.revision,
            documentId: source.document.id,
            documentRevision: source.documentRevision,
            decidedByItemId,
            aboutProjectItemId,
          },
        })
      }),
    )
    const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    const retry = retryable(failure)
    const published = Exit.isSuccess(exit)
    await tx
      .update(job)
      .set({
        status: published ? 'published' : retry ? 'pending' : 'failed',
        lastError: published
          ? null
          : retry
            ? 'Temporary Brain publication failure'
            : 'Decision or source unavailable',
        completedAt: published ? new Date() : null,
        leaseToken: null,
        leaseUntil: null,
        ...(retry ? { nextAttemptAt: sql`now() + interval '5 minutes'` } : {}),
      })
      .where(and(eq(job.id, jobId), eq(job.leaseToken, leaseToken)))
    await tx
      .update(proposals)
      .set({ publishStatus: published ? 'published' : 'failed' })
      .where(eq(proposals.id, proposal.id))
    if (published)
      await archiveInboxItemsByKey({
        db: tx,
        workspaceId,
        itemKeys: [`brain_proposal:${proposal.id}`],
      })
    return published ? ('published' as const) : ('failed' as const)
  })
