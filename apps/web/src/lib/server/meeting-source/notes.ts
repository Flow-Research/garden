import { Kind, type BrainItem, type WorkspaceId } from '@garden/brain/domain'
import { membersScope, scopeKey } from '@garden/brain/domain/scope'
import { MeetingNotesTooLarge, WriteConflict } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { meetingNotes, member } from '@garden/db/schema'
import { and, eq } from 'drizzle-orm'
import { DateTime, Effect, Schedule, Schema } from 'effect'
import type { Db } from '../db'
import { removeEmails } from './plan'

/** A persistence failure without provider content in its message. */
export class MeetingNotesDatabaseError extends Schema.TaggedError<MeetingNotesDatabaseError>()(
  'MeetingNotesDatabaseError',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** Adapts notes ledger operations without holding transactions during external calls. */
const notesQuery = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: async () => run(),
    catch: (cause) =>
      new MeetingNotesDatabaseError({
        message: 'Meeting notes persistence failed.',
        cause,
      }),
  })

export type NotesRow = typeof meetingNotes.$inferSelect
type Store = { db: Db; brain: BrainShape; workspaceId: WorkspaceId }
type NotesText = {
  row: NotesRow
  memberId: string
  name: string
  text: string
  modifiedTime: string
}
type Reconcile = {
  restricts: boolean
  /** The Meeting whose Calendar writer is removing this file. */
  detachedMeeting?: string | undefined
  text?: NotesText | undefined
  /** Keeps only members who can already read the Document. */
  narrowOnly?: boolean
}

/** Marks an unfilled placeholder so retries export despite a stale ledger time. */
export const MEETING_NOTES_PLACEHOLDER_LABEL = 'Meeting notes'

/** Selects the persisted attachments of a Meeting, including deletion repair work. */
export const notesMeetingFilter = (workspaceId: string, key: string) =>
  and(
    eq(meetingNotes.workspaceId, workspaceId),
    eq(meetingNotes.meetingKey, key),
  )

const fileFilter = (workspaceId: string, fileId: string) =>
  and(
    eq(meetingNotes.workspaceId, workspaceId),
    eq(meetingNotes.fileId, fileId),
  )

const audience = (item: BrainItem | null): readonly string[] =>
  item?.scope?.kind === 'members' ? item.scope.userIds : []

const conflict = () =>
  new WriteConflict({ message: 'Meeting notes changed during reconciliation.' })

/** Reuses the Meeting conflict policy for independently retried notes writes. */
const retryNotesConflicts = <A, E extends { readonly _tag: string }>(
  effect: Effect.Effect<A, E>,
) =>
  Effect.retry(effect, {
    while: (error) => error._tag === 'WriteConflict',
    times: 6,
    schedule: Schedule.jittered(Schedule.exponential('100 millis')),
  })

/**
 * Makes one file match every associated Meeting. Document revision is read
 * before the ledger and Meetings so a concurrent restriction fences this save.
 * Detached rows are omitted only by the Calendar writer removing them.
 */
const reconcileFile = Effect.fn('MeetingNotes.reconcileFile')(function* (
  { db, brain, workspaceId }: Store,
  fileId: string,
  { restricts, detachedMeeting, text, narrowOnly = false }: Reconcile,
) {
  const key = `gdrive:${fileId}`
  const document = yield* brain.readMeetingNotesByCanonicalKey(workspaceId, key)
  const rows = yield* notesQuery(() =>
    db.select().from(meetingNotes).where(fileFilter(workspaceId, fileId)),
  )
  const attached = rows.filter((row) => row.meetingKey !== detachedMeeting)
  const meetings = yield* Effect.forEach(attached, (row) =>
    brain.readMeetingByCanonicalKey(workspaceId, row.meetingKey),
  )
  const [first, ...rest] = meetings
  const userIds = audience(first ?? null).filter(
    (id) =>
      rest.every((item) => audience(item).includes(id)) &&
      (!narrowOnly || audience(document).includes(id)),
  )

  if (document !== null && detachedMeeting !== undefined) {
    const meeting = yield* brain.readMeetingByCanonicalKey(
      workspaceId,
      detachedMeeting,
    )
    if (meeting !== null)
      yield* brain.unlinkItems({
        tenantId: workspaceId,
        from: meeting.id,
        to: document.id,
        edge: 'HAS_NOTES',
      })
  }
  if (userIds.length === 0) {
    if (document !== null) {
      yield* brain.deleteMeetingNotes({
        tenantId: workspaceId,
        itemId: document.id,
        ifRevision: document.revision ?? '',
      })
    }
    // Also repair a crash after deletion but before the ledger reset.
    yield* notesQuery(() =>
      db
        .update(meetingNotes)
        .set({ modifiedTime: null })
        .where(fileFilter(workspaceId, fileId)),
    )
    return { kind: 'skipped' } as const
  }

  if (text !== undefined) {
    const sourceIndex = attached.findIndex(
      (row) => row.meetingKey === text.row.meetingKey,
    )
    const sourceAudience = audience(meetings[sourceIndex] ?? null)
    const [membership] = yield* notesQuery(() =>
      db
        .select({ userId: member.userId })
        .from(member)
        .where(
          and(
            eq(member.organizationId, workspaceId),
            eq(member.userId, text.memberId),
          ),
        )
        .limit(1),
    )
    if (
      sourceIndex < 0 ||
      !membership ||
      !sourceAudience.includes(text.memberId)
    )
      return { kind: 'skipped' } as const
  }

  if (document === null) {
    if (text === undefined) return { kind: 'skipped' } as const
    yield* brain.addItem(
      {
        tenantId: workspaceId,
        kind: Kind.make('note'),
        type: 'document',
        label: MEETING_NOTES_PLACEHOLDER_LABEL,
        body: '',
        canonical: { type: 'gdrive', value: key },
        scope: membersScope([text.memberId]),
        origin: {
          actor: { _tag: 'Human', userId: text.memberId },
          at: yield* DateTime.now,
        },
      },
      { ifRevision: null },
    )
    // Restart from the placeholder's revision and current audiences before filling it.
    return yield* Effect.fail(conflict())
  }

  const scope = membersScope(userIds)
  let saved = document
  if (
    text !== undefined ||
    restricts ||
    document.scope === undefined ||
    scopeKey(document.scope) !== scopeKey(scope)
  ) {
    saved = yield* brain.addItem(
      {
        ...document,
        scope,
        ...(text === undefined
          ? {}
          : {
              label: removeEmails(text.name),
              body: removeEmails(text.text),
              origin: {
                actor: { _tag: 'Human' as const, userId: text.memberId },
                at: yield* DateTime.now,
              },
            }),
      },
      { ifRevision: document.revision ?? '' },
    )
  }
  for (const meeting of meetings) {
    if (meeting !== null)
      yield* brain.linkItems({
        tenantId: workspaceId,
        from: meeting.id,
        to: saved.id,
        edge: 'HAS_NOTES',
        actor: saved.origin.actor,
      })
  }
  const latestRows = yield* notesQuery(() =>
    db.select().from(meetingNotes).where(fileFilter(workspaceId, fileId)),
  )
  for (const meeting of meetings) {
    if (
      meeting !== null &&
      !latestRows.some((row) => row.meetingKey === meeting.canonical?.value)
    ) {
      yield* brain.unlinkItems({
        tenantId: workspaceId,
        from: meeting.id,
        to: saved.id,
        edge: 'HAS_NOTES',
      })
    }
  }
  const latestDocument = yield* brain.readMeetingNotesByCanonicalKey(
    workspaceId,
    key,
  )
  const latestMeetings = yield* Effect.forEach(attached, (row) =>
    brain.readMeetingByCanonicalKey(workspaceId, row.meetingKey),
  )
  if (
    JSON.stringify(latestRows) !== JSON.stringify(rows) ||
    latestDocument?.revision !== saved.revision ||
    latestMeetings.some(
      (item, index) => item?.revision !== meetings[index]?.revision,
    )
  ) {
    return yield* Effect.fail(conflict())
  }
  if (text !== undefined) {
    yield* notesQuery(() =>
      db
        .update(meetingNotes)
        .set({ modifiedTime: text.modifiedTime })
        .where(
          and(
            notesMeetingFilter(workspaceId, text.row.meetingKey),
            eq(meetingNotes.fileId, fileId),
            eq(meetingNotes.leadUserId, text.row.leadUserId),
            eq(meetingNotes.calendarKey, text.row.calendarKey),
            eq(meetingNotes.googleEventId, text.row.googleEventId),
          ),
        ),
    )
  }
  return { kind: 'saved' } as const
})

/** Repairs notes on every Meeting attempt, including unchanged and deleted Meetings. */
export const reconcileMeetingNotes = Effect.fn('MeetingNotes.reconcileMeeting')(
  function* (
    store: Store,
    meetingKey: string,
    restricts: boolean,
    fileIds?: readonly string[],
  ) {
    const rows = yield* notesQuery(() =>
      store.db
        .select()
        .from(meetingNotes)
        .where(notesMeetingFilter(store.workspaceId, meetingKey)),
    )
    const files = new Set(rows.map((row) => row.fileId))
    const meeting = yield* store.brain.readMeetingByCanonicalKey(
      store.workspaceId,
      meetingKey,
    )
    if (meeting !== null) {
      const linked = yield* store.brain.neighborhood({
        tenantId: store.workspaceId,
        itemId: meeting.id,
        edge: 'HAS_NOTES',
        direction: 'outgoing',
        viewer: null,
      })
      for (const item of linked.items) {
        if (
          item.type === 'document' &&
          item.canonical?.type === 'gdrive' &&
          item.canonical.value.startsWith('gdrive:')
        )
          files.add(item.canonical.value.slice('gdrive:'.length))
      }
    }
    for (const fileId of files) {
      const detached =
        !rows.some((row) => row.fileId === fileId) ||
        (fileIds !== undefined && !fileIds.includes(fileId))
      const reconcile = (narrowOnly: boolean) =>
        reconcileFile(store, fileId, {
          restricts,
          detachedMeeting: detached ? meetingKey : undefined,
          narrowOnly,
        })
      // New members can push a saved body past Helix's request limit. Keep the
      // saved version for members who already read it instead of failing sync.
      yield* reconcile(false).pipe(
        Effect.catchIf(
          (error) => error instanceof MeetingNotesTooLarge,
          () => reconcile(true),
        ),
      )
    }
  },
)

/** Saves fetched text only through a fresh Document revision and current audience. */
export const saveMeetingNotes = Effect.fn('MeetingNotes.save')(function* (
  store: Store,
  text: NotesText,
) {
  return yield* retryNotesConflicts(
    reconcileFile(store, text.row.fileId, { restricts: false, text }),
  ).pipe(
    Effect.catchIf(
      (error) => error instanceof MeetingNotesTooLarge,
      () => Effect.succeed({ kind: 'oversized' } as const),
    ),
  )
})
