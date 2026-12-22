import { ItemId, WorkspaceId } from '@garden/brain/domain'
import { canViewScope, type ScopeViewer } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'
import { readMeetingDecisionSource } from '@garden/brain/services/write-back'
import { Effect } from 'effect'
import type { schema } from '../db'

type Proposal = typeof schema.brainWriteProposal.$inferSelect

/** Resolves the live audience without exposing stored claims after access changes. */
export const readProposalSource = (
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
      return yield* Effect.fail(new Error('Decision source is unavailable'))
    }
    const source = yield* readMeetingDecisionSource({
      brain,
      workspaceId: proposal.workspaceId,
      meetingId: sourceMeetingItemId,
      documentKey: sourceDocumentKey,
      documentRevision: sourceDocumentRevision,
      supportingPassage,
      viewer,
    })
    // A personal decision stays personal even when the Meeting is shared.
    const scope = proposal.scope.kind === 'user' ? proposal.scope : source.scope
    return { ...source, scope, documentRevision: sourceDocumentRevision }
  })

/** Validates optional targets both before recording approval and before linking. */
export const checkDecisionLinks = (
  brain: BrainShape,
  proposal: Proposal,
  viewer: ScopeViewer,
) =>
  Effect.gen(function* () {
    const targets = [
      { id: proposal.links?.decidedByItemId, type: 'person' },
      { id: proposal.links?.aboutProjectItemId, type: 'project' },
    ] as const
    for (const target of targets) {
      if (target.id == null) continue
      const item = yield* brain.read(
        ItemId.make(target.id),
        WorkspaceId.make(proposal.workspaceId),
        viewer,
      )
      if (item?.type !== target.type)
        return yield* Effect.fail(
          new Error(`The ${target.type} link target is unavailable`),
        )
    }
  })
