import { and, eq } from 'drizzle-orm'
import { Effect, Exit, Cause } from 'effect'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import { Kind, WorkspaceId } from '@garden/brain/domain'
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

  const links = job.proposal.links
  const actor = {
    _tag: 'Human' as const,
    userId: job.proposal.decidedBy ?? 'unknown',
  }
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const brainService = yield* Brain
      const decision = yield* brainService.addText({
        tenantId: WorkspaceId.make(job.proposal.workspaceId),
        label: job.proposal.claim.slice(0, 80),
        body: job.proposal.claim,
        kind: Kind.make('decision'),
        scope: job.proposal.scope,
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
          yield* brainService.linkItems({
            tenantId: WorkspaceId.make(job.proposal.workspaceId),
            from: decision.id,
            to: target,
            edge,
            actor,
          })
        }
      }
    }),
  )

  if (Exit.isFailure(exit)) {
    const message = Cause.squash(exit.cause)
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
