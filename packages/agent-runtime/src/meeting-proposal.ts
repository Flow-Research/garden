import { ItemId, WorkspaceId } from '@garden/brain/domain'
import { HelixError } from '@garden/brain/errors'
import { orgScope, type ScopeViewer } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'
import {
  decisionNotesFileId,
  readMeetingProposalSource,
} from '@garden/brain/services/write-back'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { lockNotesFile, type Db } from '@garden/db/runtime'
import { brainWriteProposal, member, meetingNotes } from '@garden/db/schema'
import {
  meetingProposalSchema,
  type MeetingProposal,
} from '@garden/db/validation'
import { Result, TaggedError } from 'better-result'
import { and, eq } from 'drizzle-orm'
import { Cause, Effect } from 'effect'
import { z } from 'zod'
import { brainToolViewer, type BrainToolContext } from './agent-tools/brain'

/** Uses a collision-resistant digest because this value backs unique indexes. */
export const claimDigest = async (value: string): Promise<string> => {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  )
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

const extractionProducer = z
  .object({
    type: z.literal('extraction'),
    extractionId: z.string().trim().min(1),
    proposalKey: z.string().trim().min(1),
    reviewerId: z.uuid().nullable(),
    similarToProposalId: z.uuid().optional(),
  })
  .strict()

type RunProducer = {
  type: 'run'
  runId: string
  claimHash: string
  scope: (typeof brainWriteProposal.$inferInsert)['scope']
  reviewerId: string | null
  getContext: (
    tool: 'brain_search' | 'add_to_brain',
  ) => BrainToolContext | null | Promise<BrainToolContext | null>
}

type Submission = {
  db: Db
  brain: BrainShape
  workspaceId: string
  confidence: number
  proposal: MeetingProposal
  producer: RunProducer | z.infer<typeof extractionProducer>
}

class SubmissionError extends TaggedError('SubmissionError')<{
  message: string
  reason: 'unavailable' | 'refused' | 'stale' | 'invalid'
  cause?: unknown
}>() {}

const refused = (
  message: string,
  reason: SubmissionError['reason'] = 'refused',
) => Result.err(new SubmissionError({ message, reason }))

/** Server-only submission. Run grants and automatic reviewer assignment never come from tool arguments. */
export async function submitMeetingProposal(input: Submission) {
  const { db, brain, workspaceId, confidence } = input
  const parsed = meetingProposalSchema.safeParse(input.proposal)
  if (
    !parsed.success ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1
  )
    return refused('Invalid meeting proposal.', 'invalid')
  const proposal = parsed.data
  const producer =
    input.producer.type === 'run'
      ? input.producer
      : extractionProducer.safeParse(input.producer).data
  if (!producer)
    return refused(
      'Invalid meeting extraction identity or reviewer.',
      'invalid',
    )
  const snapshot = proposal.sourceDocumentKey.endsWith('#approved')
  if (producer.type === 'extraction' && snapshot)
    return refused('Meeting extraction requires live notes.', 'invalid')
  const runId =
    producer.type === 'run'
      ? producer.runId
      : `meeting-extraction:${producer.extractionId}`
  const claimHash =
    producer.type === 'run'
      ? producer.claimHash
      : await claimDigest(
          JSON.stringify([
            'meeting-extraction',
            proposal.proposalType,
            proposal.sourceMeetingItemId,
            proposal.sourceDocumentKey,
            proposal.sourceDocumentRevision,
            producer.proposalKey,
          ]),
        )
  const reviewerId = producer.reviewerId
  const operationKey =
    producer.type === 'extraction'
      ? `${runId}:${producer.proposalKey}:${claimHash}`
      : `${runId}:${claimHash}`
  const store = () =>
    db.transaction(async (tx) => {
      await lockNotesFile(
        tx,
        workspaceId,
        decisionNotesFileId(proposal.sourceDocumentKey),
      )
      if (producer.type === 'extraction') {
        const attachments = await tx
          .select({ meetingKey: meetingNotes.meetingKey })
          .from(meetingNotes)
          .where(
            and(
              eq(meetingNotes.workspaceId, workspaceId),
              eq(
                meetingNotes.fileId,
                decisionNotesFileId(proposal.sourceDocumentKey),
              ),
              eq(meetingNotes.detaching, false),
            ),
          )
          .limit(2)
        if (attachments.length > 1)
          return refused(
            'Meeting notes are attached to more than one meeting.',
            'stale',
          )
      }
      let viewer: ScopeViewer | null = null
      if (producer.type === 'run') {
        const reader = await producer.getContext('brain_search')
        if (
          !reader ||
          reader.workspaceId !== workspaceId ||
          (reader.userId ?? null) !== reviewerId
        )
          return refused('Brain read is not permitted.')
        if (reader.readAudience === 'org' && !snapshot)
          return refused(
            'Issue decisions require workspace-approved meeting notes.',
          )
        viewer = brainToolViewer(reader)
      } else if (reviewerId !== null) {
        const [membership] = await tx
          .select({ id: member.id })
          .from(member)
          .where(
            and(
              eq(member.organizationId, workspaceId),
              eq(member.userId, reviewerId),
            ),
          )
          .for('share')
        if (!membership) return refused('Reviewer is not a workspace member.')
        viewer = {
          userId: reviewerId,
          teamIds: new Set(
            await loadBrainViewerTeamIds(tx, {
              workspaceId,
              userId: reviewerId,
            }),
          ),
        }
      }
      const checked = await Effect.runPromiseExit(
        Effect.gen(function* () {
          yield* readMeetingProposalSource({
            brain,
            workspaceId,
            meetingId: proposal.sourceMeetingItemId,
            documentKey: proposal.sourceDocumentKey,
            documentRevision: proposal.sourceDocumentRevision,
            supportingPassage: proposal.supportingPassage,
            viewer,
          })
          const tenantId = WorkspaceId.make(workspaceId)
          for (const [id, type] of [
            [proposal.links.decidedByItemId, 'person'],
            [proposal.links.aboutProjectItemId, 'project'],
          ] as const) {
            if (id === null) continue
            const target = yield* brain.read(ItemId.make(id), tenantId, viewer)
            if (target?.type !== type) return 'invalid_link' as const
          }
          return 'verified' as const
        }),
      )
      if (checked._tag === 'Failure')
        return refused(
          'Decision source notes are not readable or have changed.',
          checked.cause.reasons.some(
            (reason) =>
              Cause.isFailReason(reason) && reason.error instanceof HelixError,
          )
            ? 'unavailable'
            : 'stale',
        )
      if (checked.value === 'invalid_link')
        return refused(
          'Choose a readable person and project in this workspace or leave the unavailable links blank.',
        )
      if (
        producer.type === 'run' &&
        !(await producer.getContext('add_to_brain'))
      )
        return refused('Brain write is not permitted.')
      const [created] = await tx
        .insert(brainWriteProposal)
        .values({
          ...proposal,
          workspaceId,
          runId,
          operationKey,
          claimHash,
          confidence,
          assignedReviewerId: reviewerId,
          scope: producer.type === 'run' ? producer.scope : orgScope(),
          similarToProposalId:
            producer.type === 'extraction'
              ? producer.similarToProposalId
              : null,
          status: 'pending',
        })
        .onConflictDoNothing()
        .returning({ id: brainWriteProposal.id })
      return Result.ok(
        created
          ? { status: 'created' as const, id: created.id }
          : { status: 'duplicate' as const },
      )
    })
  return Result.flatten(
    await Result.tryPromise({
      try: store,
      catch: (cause) =>
        new SubmissionError({
          message: 'Could not store meeting proposal.',
          reason: 'unavailable',
          cause,
        }),
    }),
  )
}
