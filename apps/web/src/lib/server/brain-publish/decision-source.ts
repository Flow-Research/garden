import { ItemId, WorkspaceId } from '@garden/brain/domain'
import { canViewScope, type ScopeViewer } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'
import { WriteConflict } from '@garden/brain/errors'
import { currentDecisionAudience } from '../meeting-source/notes-change'
import {
  decisionNotesFileId,
  readMeetingProposalSource,
} from '@garden/brain/services/write-back'
import { Effect } from 'effect'
import type { Db, schema } from '../db'

type Proposal = Omit<
  typeof schema.brainWriteProposal.$inferSelect,
  'proposalType'
>

/** Resolves the live audience without exposing stored claims after access changes. */
export const readProposalSource = (
  db: Db,
  brain: BrainShape,
  proposal: Proposal,
  viewer: ScopeViewer,
) =>
  Effect.gen(function* () {
    const {
      sourceMeetingItemId,
      sourceDocumentKey,
      sourceDocumentRevision,
      supportingPassage,
    } = proposal
    if (
      !sourceMeetingItemId ||
      !sourceDocumentKey ||
      !sourceDocumentRevision ||
      !supportingPassage ||
      proposal.assignedReviewerId !== viewer.userId ||
      !canViewScope(proposal.scope, viewer)
    ) {
      return yield* Effect.fail(new Error('Meeting source is unavailable'))
    }
    const source = yield* readMeetingProposalSource({
      brain,
      workspaceId: proposal.workspaceId,
      meetingId: sourceMeetingItemId,
      documentKey: sourceDocumentKey,
      documentRevision: sourceDocumentRevision,
      supportingPassage,
      viewer,
    })
    const meetingKey = source.meeting.canonical?.value
    const audience = sourceDocumentKey.endsWith('#approved')
      ? 'snapshot'
      : source.scope.kind === 'members'
        ? source.scope.userIds
        : undefined
    if (
      !meetingKey ||
      !audience ||
      !(yield* Effect.tryPromise(() =>
        currentDecisionAudience(
          db,
          proposal.workspaceId,
          decisionNotesFileId(sourceDocumentKey),
          meetingKey,
          audience,
        ),
      ))
    )
      return yield* Effect.fail(
        new WriteConflict({ message: 'Meeting access is changing' }),
      )
    // A personal decision stays personal even when the Meeting is shared.
    const scope = proposal.scope.kind === 'user' ? proposal.scope : source.scope
    return { ...source, scope, documentRevision: sourceDocumentRevision }
  })

/** Resolve names only for targets visible to this reviewer in the proposal workspace. */
export const readDecisionLinks = (
  brain: BrainShape,
  proposal: Proposal,
  viewer: ScopeViewer,
) => {
  const read = (id: string | null | undefined, type: 'person' | 'project') =>
    id == null
      ? Effect.succeed(null)
      : brain
          .read(ItemId.make(id), WorkspaceId.make(proposal.workspaceId), viewer)
          .pipe(Effect.map((item) => (item?.type === type ? item : null)))
  return Effect.all(
    {
      person: read(proposal.links?.decidedByItemId, 'person'),
      project: read(proposal.links?.aboutProjectItemId, 'project'),
    },
    { concurrency: 2 },
  )
}

/** Reject missing or mismatched link targets at edit, approval and publication. */
export const checkDecisionLinks = (
  brain: BrainShape,
  proposal: Proposal,
  viewer: ScopeViewer,
) =>
  Effect.gen(function* () {
    const targets = yield* readDecisionLinks(brain, proposal, viewer)
    if (proposal.links?.decidedByItemId != null && !targets.person)
      return yield* Effect.fail(
        new Error('Choose an available decision-maker or clear the link.'),
      )
    if (proposal.links?.aboutProjectItemId != null && !targets.project)
      return yield* Effect.fail(
        new Error('Choose an available project or clear the link.'),
      )
    return targets
  })
