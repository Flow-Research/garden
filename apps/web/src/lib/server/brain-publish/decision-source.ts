import { canViewScope, type BrainScope } from '@garden/brain/domain/scope'
import { ItemId, WorkspaceId } from '@garden/brain/domain'
import type { BrainShape } from '@garden/brain/services/brain'
import { Effect } from 'effect'

type DecisionSourceInput = {
  brain: BrainShape
  workspaceId: string
  meetingId: string
  documentKey: string
  documentRevision: string
  supportingPassage: string
  viewer: { userId: string; teamIds: ReadonlySet<string> }
}

const decisionScope = (
  meetingScope: BrainScope | undefined,
  documentScope: BrainScope | undefined,
): BrainScope | null => {
  if (meetingScope === undefined || documentScope === undefined) return null
  if (meetingScope.kind === 'org') return documentScope
  if (documentScope.kind === 'org') return meetingScope
  if (meetingScope.kind !== 'members' || documentScope.kind !== 'members')
    return null
  const documentAudience = new Set(documentScope.userIds)
  const userIds = meetingScope.userIds.filter((userId) =>
    documentAudience.has(userId),
  )
  return userIds.length === 0 ? null : { kind: 'members', userIds }
}

/** Reads a meeting decision's live, still-linked notes version and effective audience. */
export const readMeetingDecisionSource = (input: DecisionSourceInput) =>
  Effect.gen(function* () {
    const tenantId = WorkspaceId.make(input.workspaceId)
    const viewer = input.viewer
    const meeting = yield* input.brain.read(
      ItemId.make(input.meetingId),
      tenantId,
      viewer,
    )
    if (meeting?.type !== 'meeting')
      return yield* Effect.fail(new Error('source meeting is unavailable'))

    const document = yield* input.brain.readNoteByCanonicalKey({
      tenantId,
      key: input.documentKey,
      type: 'document',
      canonicalType: 'gdrive',
    })
    if (
      document === null ||
      document.revision !== input.documentRevision ||
      document.scope === undefined ||
      !canViewScope(document.scope, viewer) ||
      !document.body?.includes(input.supportingPassage)
    )
      return yield* Effect.fail(
        new Error('source notes changed or are unavailable'),
      )

    const neighborhood = yield* input.brain.neighborhood({
      tenantId,
      itemId: meeting.id,
      edge: 'HAS_NOTES',
      direction: 'outgoing',
      viewer,
    })
    if (!neighborhood.edges.some((edge) => edge.to === document.id))
      return yield* Effect.fail(
        new Error('source notes are no longer linked to the meeting'),
      )

    const scope = decisionScope(meeting.scope, document.scope)
    if (scope === null)
      return yield* Effect.fail(
        new Error('source audience cannot be represented'),
      )
    return { meeting, document, scope }
  })
