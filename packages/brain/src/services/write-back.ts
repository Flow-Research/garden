import { canViewScope, type BrainScope } from '../domain/scope.ts'
import { ItemId, WorkspaceId } from '../domain/items.ts'
import type { BrainShape } from './Brain.ts'
import { Effect } from 'effect'

type MeetingSourceInput = {
  brain: BrainShape
  workspaceId: string
  meetingId: string
  documentKey: string
  documentRevision: string
  supportingPassage: string
  /** Only a trusted extractor recording an unassigned finding can read without a viewer. */
  viewer: { userId: string | undefined; teamIds: ReadonlySet<string> } | null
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

/** Live notes and their workspace snapshot share one Drive file lock. */
export const decisionNotesFileId = (key: string) =>
  key.slice('gdrive:'.length).replace(/#approved$/, '')

/** Reads the exact linked notes version and audience the decision cites. */
export const readMeetingProposalSource = (input: MeetingSourceInput) =>
  Effect.gen(function* () {
    if (
      !/^gdrive:[^#]+(?:#approved)?$/.test(input.documentKey) ||
      !input.supportingPassage.trim()
    )
      return yield* Effect.fail(new Error('invalid decision source'))
    const tenantId = WorkspaceId.make(input.workspaceId)
    const viewer = input.viewer
    const meeting = yield* input.brain.read(
      ItemId.make(input.meetingId),
      tenantId,
      viewer,
    )
    if (meeting?.type !== 'meeting' || meeting.scope === undefined)
      return yield* Effect.fail(new Error('source meeting is unavailable'))

    const snapshot = input.documentKey.endsWith('#approved')
    const document = yield* input.brain.readNoteByCanonicalKey({
      tenantId,
      key: input.documentKey,
      type: 'document',
      canonicalType: snapshot ? 'gdrive_approved' : 'gdrive',
    })
    if (
      document === null ||
      document.revision !== input.documentRevision ||
      document.scope === undefined ||
      (snapshot &&
        (document.scope.kind !== 'org' || meeting.scope.kind !== 'org')) ||
      (viewer !== null && !canViewScope(document.scope, viewer)) ||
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

export type WriteCandidate = {
  readonly claimHash: string
  readonly claim: string
  readonly kind: string
  readonly confidence: number
  readonly sensitive: boolean
  readonly scope: 'org' | 'user'
  readonly duplicateOf?: string
}

export const RECOGNIZED_BRAIN_WRITE_BACK_KINDS = [
  'decision',
  'fact',
  'rule',
  'owner',
  'definition',
  'gotcha',
] as const

const recognizedKinds = new Set<string>(RECOGNIZED_BRAIN_WRITE_BACK_KINDS)

export type WriteDecision =
  | {
      readonly action: 'link'
      readonly candidate: WriteCandidate
      readonly existingItemId: string
    }
  | { readonly action: 'write'; readonly candidate: WriteCandidate }
  | {
      readonly action: 'review'
      readonly candidate: WriteCandidate
      readonly reason:
        | 'decision'
        | 'sensitive'
        | 'low_confidence'
        | 'unknown_kind'
        | 'user_scope'
    }
  | {
      readonly action: 'skip'
      readonly candidate: WriteCandidate
      readonly reason: 'blank_claim' | 'invalid_confidence' | 'invalid_scope'
    }

export type WriteBackPolicy = {
  readonly directWriteConfidence: number
}

export const decideWriteBack = (
  candidates: readonly WriteCandidate[],
  policy: WriteBackPolicy,
): readonly WriteDecision[] =>
  candidates.map((candidate): WriteDecision => {
    if (candidate.claim.trim() === '') {
      return { action: 'skip', candidate, reason: 'blank_claim' }
    }
    if (!Number.isFinite(candidate.confidence)) {
      return { action: 'skip', candidate, reason: 'invalid_confidence' }
    }
    if (candidate.confidence < 0 || candidate.confidence > 1) {
      return { action: 'skip', candidate, reason: 'invalid_confidence' }
    }
    if (candidate.scope !== 'org' && candidate.scope !== 'user') {
      return { action: 'skip', candidate, reason: 'invalid_scope' }
    }
    if (candidate.scope === 'user') {
      return { action: 'review', candidate, reason: 'user_scope' }
    }
    if (candidate.kind === 'decision') {
      return { action: 'review', candidate, reason: 'decision' }
    }
    if (!recognizedKinds.has(candidate.kind)) {
      return { action: 'review', candidate, reason: 'unknown_kind' }
    }
    const duplicateOf = candidate.duplicateOf?.trim()
    if (duplicateOf !== undefined && duplicateOf !== '') {
      return { action: 'link', candidate, existingItemId: duplicateOf }
    }
    if (candidate.sensitive) {
      return { action: 'review', candidate, reason: 'sensitive' }
    }
    if (candidate.confidence < policy.directWriteConfidence) {
      return { action: 'review', candidate, reason: 'low_confidence' }
    }
    return { action: 'write', candidate }
  })
