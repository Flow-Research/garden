import type { WorkspaceId } from '@garden/brain/domain'
import { canViewScope } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'
import { personSourceKey } from '@garden/brain/services/person'
import { calendarMeeting, meetingNotes, member, user } from '@garden/db/schema'
import { createGardenLogger } from '@garden/observability/logger'
import { Result, TaggedError } from 'better-result'
import { and, eq } from 'drizzle-orm'
import { DateTime, Effect } from 'effect'
import type { z } from 'zod'
import type { Db } from '../db'
import {
  meetingExtractionForNotes,
  type meetingExtractionSchema,
} from './extraction'
import { failureFields } from './failure-fields'
import { CANCELLED_SUMMARY } from './write-meeting'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'meeting-resolution',
})

type Member = { userId: string; name: string }

type Owner =
  | { kind: 'resolved'; userId: string; personKey: string }
  | { kind: 'ambiguous' }
  | { kind: 'external' }
  | { kind: 'unmatched' }
  | { kind: 'unassigned' }
  | { kind: 'unresolved' }

const normalize = (name: string) =>
  name.trim().replace(/\s+/gu, ' ').toLowerCase()

const pronoun =
  /^(?:i|me|myself|we|us|ourselves|you|yourself|yourselves|he|him|himself|she|her|herself|they|them|themself|themselves|it|itself|someone|anyone|everyone|everybody|all)$/u
const group = /(?:^| )(?:team|group|department|committee|staff)$| (?:and|&) /u

/** Indexes one workspace's current members without using attendance or read access. */
export function createOwnerResolver(members: readonly Member[]) {
  const names = new Map<string, Owner>()
  for (const { userId, name } of members) {
    const full = normalize(name)
    if (!full) continue
    const first = full.split(' ', 1)[0]
    // A one-word display name and another member's first name compete equally.
    for (const key of [full, first]) {
      if (!key) continue
      const previous = names.get(key)
      if (!previous) {
        names.set(key, {
          kind: 'resolved',
          userId,
          personKey: personSourceKey(userId),
        })
      } else if (previous.kind === 'resolved' && previous.userId !== userId) {
        names.set(key, { kind: 'ambiguous' })
      }
    }
  }

  return (ownerWording: string | null): Owner => {
    if (ownerWording === null) return { kind: 'unassigned' }
    const name = normalize(ownerWording)
    if (pronoun.test(name) || group.test(name)) return { kind: 'unresolved' }
    if (/\((?:vendor|external)\)$/u.test(name)) return { kind: 'external' }
    return names.get(name) ?? { kind: 'unmatched' }
  }
}

type Source = {
  workspaceId: WorkspaceId
  meetingKey: string
  documentKey: string
  modifiedTime: string
}

type Extraction = z.infer<typeof meetingExtractionSchema>

class MeetingResolutionError extends TaggedError('MeetingResolutionError')<{
  service: 'database' | 'brain'
  message: string
}>() {}

const query = <T>(run: () => PromiseLike<T>) =>
  Result.tryPromise({
    try: async () => run(),
    catch: (cause) => {
      logger.error('meeting_resolution.read_failed', {
        dependency: 'database',
        ...failureFields(cause),
      })
      return new MeetingResolutionError({
        service: 'database',
        message: 'Could not read meeting membership or attachments.',
      })
    },
  })

const unavailable = { kind: 'ineligible', reason: 'unavailable' } as const

const readLinkedNotes = Effect.fn('MeetingResolution.readLinkedNotes')(
  function* (
    brain: BrainShape,
    { workspaceId, meetingKey, documentKey }: Source,
    readerUserId: string,
  ) {
    const viewer = { userId: readerUserId, teamIds: new Set<string>() }
    // The canonical lookup is tenant-scoped but has no viewer. Only use it to
    // locate the current root for the reader's scoped graph traversal.
    const root = yield* brain.readNoteByCanonicalKey({
      tenantId: workspaceId,
      key: meetingKey,
      type: 'meeting',
      canonicalType: 'gcal',
    })
    if (!root?.scope || !canViewScope(root.scope, viewer)) return unavailable

    const graph = yield* brain.neighborhood({
      tenantId: workspaceId,
      itemId: root.id,
      edge: 'HAS_NOTES',
      direction: 'outgoing',
      viewer,
    })
    const meeting = graph.items.find((item) => item.id === root.id)
    const document = graph.items.find(
      (item) =>
        item.kind === 'note' &&
        item.type === 'document' &&
        item.canonical?.type === 'gdrive' &&
        item.canonical.value === documentKey,
    )
    if (
      !meeting?.scope ||
      document?.scope?.kind !== 'members' ||
      !graph.edges.some(
        (edge) => edge.from === meeting.id && edge.to === document.id,
      )
    )
      return unavailable
    if (meeting.summary === CANCELLED_SUMMARY)
      return { kind: 'ineligible', reason: 'cancelled' } as const
    if (!document.body?.trim())
      return { kind: 'ineligible', reason: 'empty_notes' } as const
    return {
      kind: 'linked',
      body: document.body,
      occurredAt: document.occurredAt,
      meetingScope: meeting.scope,
      documentScope: document.scope,
    } as const
  },
)

/** Verifies one saved extraction for the current reader and keeps ownership separate from access. */
export function resolveMeetingExtraction(input: {
  db: Db
  brain: BrainShape
  readerUserId: string
  source: Source
  extraction: Extraction
}) {
  return Result.gen(async function* () {
    const { db, brain, readerUserId, source, extraction } = input
    const { workspaceId, meetingKey, documentKey, modifiedTime } = source
    if (!/^gcal:\S/u.test(meetingKey) || !/^gdrive:\S/u.test(documentKey))
      return Result.ok(unavailable)

    const members = yield* Result.await(
      query(() =>
        db
          .select({ userId: user.id, name: user.name })
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .where(eq(member.organizationId, workspaceId)),
      ),
    )
    if (!members.some((candidate) => candidate.userId === readerUserId))
      return Result.ok(unavailable)

    // Count attachments in the ledger, including ones hidden from this reader.
    // A visible edge alone cannot establish which Meeting a passage belongs to.
    const attachments = yield* Result.await(
      query(() =>
        db
          .select({
            key: meetingNotes.meetingKey,
            checkpoint: meetingNotes.modifiedTime,
            pending: calendarMeeting.pendingUserIds,
          })
          .from(meetingNotes)
          .leftJoin(
            calendarMeeting,
            and(
              eq(calendarMeeting.workspaceId, meetingNotes.workspaceId),
              eq(calendarMeeting.meetingKey, meetingNotes.meetingKey),
            ),
          )
          .where(
            and(
              eq(meetingNotes.workspaceId, workspaceId),
              eq(meetingNotes.fileId, documentKey.slice('gdrive:'.length)),
              eq(meetingNotes.detaching, false),
            ),
          ),
      ),
    )
    const attachment = attachments.find((row) => row.key === meetingKey)
    if (
      !attachment ||
      attachments.some(
        ({ pending }) => pending && !pending.includes(readerUserId),
      )
    )
      return Result.ok(unavailable)

    // A narrowing save clears its pending audience only after updating Brain.
    // Read scopes after the ledger so a cleared restriction is already visible.
    const notes = yield* Result.await(
      Result.tryPromise({
        try: () =>
          Effect.runPromise(readLinkedNotes(brain, source, readerUserId)),
        catch: (cause) => {
          logger.error('meeting_resolution.read_failed', {
            dependency: 'brain',
            ...failureFields(cause),
          })
          return new MeetingResolutionError({
            service: 'brain',
            message: 'Could not read linked meeting notes.',
          })
        },
      }),
    )
    if (notes.kind === 'ineligible') return Result.ok(notes)

    if (attachments.length > 1)
      return Result.ok({
        kind: 'ineligible',
        reason: 'ambiguous_meeting',
      } as const)

    if (
      !attachment.checkpoint ||
      !notes.occurredAt ||
      Date.parse(modifiedTime) !== DateTime.toEpochMillis(notes.occurredAt) ||
      Date.parse(attachment.checkpoint) !==
        DateTime.toEpochMillis(notes.occurredAt)
    )
      return Result.ok({ kind: 'ineligible', reason: 'stale_source' } as const)

    const checked = meetingExtractionForNotes(notes.body).safeParse(extraction)
    if (!checked.success)
      return Result.ok({
        kind: 'ineligible',
        reason: 'invalid_extraction',
      } as const)

    const resolve = createOwnerResolver(members)
    const enrich = <T extends { ownerWording: string | null }>(finding: T) => {
      const owner = resolve(finding.ownerWording)
      if (owner.kind !== 'resolved')
        return { ...finding, owner, sourceAccess: 'not_applicable' } as const
      const viewer = { userId: owner.userId, teamIds: new Set<string>() }
      const allowed =
        canViewScope(notes.meetingScope, viewer) &&
        canViewScope(notes.documentScope, viewer) &&
        (attachment.pending === null ||
          attachment.pending.includes(owner.userId))
      return {
        ...finding,
        owner,
        sourceAccess: allowed ? 'allowed' : 'denied',
      } as const
    }
    return Result.ok({
      kind: 'validated',
      source: {
        workspaceId,
        meetingKey,
        documentKey,
        modifiedTime: attachment.checkpoint,
      },
      decisions: checked.data.decisions.map(enrich),
      actionItems: checked.data.actionItems.map(enrich),
    } as const)
  })
}
