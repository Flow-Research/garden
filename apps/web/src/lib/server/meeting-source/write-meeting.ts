import {
  Kind,
  type BrainItem,
  type ItemId,
  type NewBrainItem,
  type WorkspaceId,
} from '@garden/brain/domain'
import {
  MAX_MEMBERS_SCOPE_USER_IDS,
  membersScope,
  orgScope,
} from '@garden/brain/domain/scope'
import { WriteConflict } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { personSourceKey } from '@garden/brain/services/person'
import {
  calendarEventLink,
  calendarMeeting,
  calendarSyncState,
  meetingNotes,
  member,
} from '@garden/db/schema'
import { and, eq, getTableColumns, inArray, notInArray, sql } from 'drizzle-orm'
import { DateTime, Effect, Schedule, Schema } from 'effect'
import { writeBrainPerson } from '../brain-person'
import type { Db } from '../db'
import type { MeetingPlan } from './plan'
import {
  detachSnapshot,
  meetingAudience,
  narrowMeetingNotes,
  notesMeetingFilter,
  reconcileMeetingNotes,
} from './notes'
import {
  detachedApprovalFiles,
  leavePendingReview,
  lockNotesFiles,
  notifyRemovedAttachment,
  publishedAttachment,
  reviewNewAttachment,
  retireDecisionProposals,
} from './notes-change'
import {
  calendarIsFresh,
  lockCalendarCursor,
  type CalendarSourceCursor,
} from './sync-state'

/** Reports a failure to read or save the Postgres and Google state behind a Meeting. */
export class BrainMeetingDatabaseError extends Schema.TaggedError<BrainMeetingDatabaseError>()(
  'BrainMeetingDatabaseError',
  { message: Schema.String, cause: Schema.Defect() },
) {}

/**
 * A save that had already restricted a Meeting removed it while publication
 * held its locks. Publication rolls back for the next Calendar sync to retry,
 * so conflict retries would only hold those locks longer.
 */
class PublishedMeetingGone extends Schema.TaggedError<PublishedMeetingGone>()(
  'PublishedMeetingGone',
  { message: Schema.String },
) {}

type MeetingWrite = {
  db: Db
  brain: BrainShape
  workspaceId: WorkspaceId
  userId: string
  googleEventId: string
  cursor: CalendarSourceCursor
  plan: MeetingPlan
  /** The workspace member that the syncing copy names as organizer. */
  organizerUserId?: string
  /** Reads a member's current Calendar copy, or null when it is unavailable. */
  readCopy: (
    userId: string,
    calendarKey: string,
    eventId: string,
  ) => Promise<MeetingPlan | null>
}

type MeetingTransaction = Parameters<Parameters<Db['transaction']>[0]>[0]

const processed = { kind: 'processed' } as const
const superseded = { kind: 'superseded' } as const

const meetingDatabaseError = (cause: unknown) =>
  new BrainMeetingDatabaseError({
    message: 'Failed to persist the calendar Meeting.',
    cause,
  })

const fromPromise = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: async () => run(), catch: meetingDatabaseError })

type MeetingStore = Pick<MeetingWrite, 'db' | 'brain' | 'workspaceId'> & {
  /** The sync behind a save, which must still own its cursor. */
  sync?: Pick<MeetingWrite, 'userId' | 'cursor'>
}

type StoredMeeting = {
  version: number
  attendeesIncomplete: boolean
  item: BrainItem | null
  /** Whether this save created the Meeting, so its audience proves nothing yet. */
  unconfirmed: boolean
}

/** What a save does to a Meeting. It leaves out whatever stays the same. */
type MeetingChange = {
  /** Refresh visibility without modifying attendance, attachment reservations or pending fences. */
  refreshVisibility?: true
  /** Whether a member lost their invite, even if they had no access to lose. */
  restricts?: boolean
  /** The new content, or null to delete the Meeting. */
  item?: NewBrainItem | null
  attendeesIncomplete?: boolean
  /** Makes the attendee links match the audience, using these People for new ones. */
  people?: ReadonlyMap<string, ItemId>
  /** Only confirmMembers.details may supply this lead attachment set. */
  notes?: {
    fileIds: readonly string[]
    leadUserId: string
    organizerUserId: string | null
    calendarKey: string
    googleEventId: string
    occurredAt: Date
  }
  /** Updates the Meeting's event links. */
  eventLinks?: (
    tx: MeetingTransaction,
    meetingId: ItemId | null,
  ) => PromiseLike<unknown>
}

const eventLinkKey = ({
  workspaceId,
  userId,
  googleEventId,
  cursor,
}: MeetingWrite) => ({
  workspaceId,
  userId,
  calendarKey: cursor.calendarKey,
  googleEventId,
})

/** The event link's primary key. */
export const eventLinkColumns = [
  calendarEventLink.workspaceId,
  calendarEventLink.userId,
  calendarEventLink.calendarKey,
  calendarEventLink.googleEventId,
]

export const CANCELLED_SUMMARY = 'Cancelled'
const CANCELLED_BODY_LINE = 'Status: cancelled'
const CANCELLED_BODY_PREFIX = `${CANCELLED_BODY_LINE}\n`
const ATTENDED_BY = 'ATTENDED_BY'

export const meetingLinksFilter = (workspaceId: WorkspaceId, key: string) =>
  and(
    eq(calendarEventLink.workspaceId, workspaceId),
    eq(calendarEventLink.meetingKey, key),
  )

const currentCalendarCopies = (
  db: Pick<Db, 'select'>,
  workspaceId: WorkspaceId,
  key: string,
) =>
  db
    .select({
      ...getTableColumns(calendarEventLink),
      fresh: calendarIsFresh(new Date()),
    })
    .from(calendarEventLink)
    .innerJoin(
      calendarSyncState,
      and(
        eq(calendarSyncState.workspaceId, calendarEventLink.workspaceId),
        eq(calendarSyncState.userId, calendarEventLink.userId),
        eq(calendarSyncState.calendarKey, calendarEventLink.calendarKey),
      ),
    )
    .innerJoin(
      member,
      and(
        eq(member.organizationId, calendarEventLink.workspaceId),
        eq(member.userId, calendarEventLink.userId),
      ),
    )
    .where(meetingLinksFilter(workspaceId, key))
    .orderBy(...eventLinkColumns)

type CalendarCopy = Awaited<ReturnType<typeof currentCalendarCopies>>[number]

const cancelMeeting = Effect.fn('BrainMeeting.cancel')(function* (
  input: MeetingWrite,
  googleEventId: string,
) {
  const { db, workspaceId, userId, cursor } = input
  const match = and(
    eq(calendarEventLink.workspaceId, workspaceId),
    eq(calendarEventLink.userId, userId),
    eq(calendarEventLink.calendarKey, cursor.calendarKey),
    eq(calendarEventLink.googleEventId, googleEventId),
  )
  const [link] = yield* fromPromise(() =>
    db.select().from(calendarEventLink).where(match).limit(1),
  )
  if (link === undefined) return processed
  const key = link.meetingKey

  const readAt = keepReads(input.readCopy)
  const isCancelled = async (
    item: BrainItem,
    version: number,
    copies: readonly CalendarCopy[],
  ) => {
    const otherCopies = copies.filter((row) => row.userId !== userId)
    const uncheckedCopies = otherCopies.filter((row) => !row.cancelled)
    let cancelled =
      meetingAuthor(item) === userId ||
      (uncheckedCopies.length === 0 && otherCopies.length > 0)
    for (const other of uncheckedCopies) {
      const live = await readAt(version)(
        other.userId,
        other.calendarKey,
        other.googleEventId,
      )
      if (live === null || declined(live)) continue
      if (live.kind === 'cancel' && live.googleEventId === other.googleEventId)
        cancelled = true
      else if (meetingKey(live) === key) return false
    }
    return cancelled
  }

  return yield* updateMeeting(
    { ...input, sync: input },
    key,
    (from) => currentCalendarCopies(from, workspaceId, key),
    Effect.fn('BrainMeeting.decideCancel')(function* (
      { item, version },
      copies,
    ) {
      const copy = copies.find(
        (row) => row.userId === userId && row.googleEventId === googleEventId,
      )
      if (copy === undefined || copy.cancelled) return {}

      const change: MeetingChange = {
        restricts: true,
        eventLinks: (tx) =>
          tx.update(calendarEventLink).set({ cancelled: true }).where(match),
      }
      if (item === null || item.summary === CANCELLED_SUMMARY) return change
      if (!(yield* fromPromise(() => isCancelled(item, version, copies))))
        return { ...change, ...keepMembers(item, (id) => id !== userId) }
      const body = item.body ?? ''
      return {
        ...change,
        item: {
          ...item,
          summary: CANCELLED_SUMMARY,
          body:
            body === CANCELLED_BODY_LINE ||
            body.startsWith(CANCELLED_BODY_PREFIX)
              ? body
              : body
                ? CANCELLED_BODY_PREFIX + body
                : CANCELLED_BODY_LINE,
        },
      }
    }),
  )
})

/**
 * Keeps what Google returned when a save starts over, so contending guests do
 * not spend their quota. A new version means that Garden has since learned of a
 * lost invite, which a kept read could predate.
 */
const keepReads = (readCopy: MeetingWrite['readCopy']) => {
  const reads = new Map<string, ReturnType<typeof readCopy>>()
  return (version: number): typeof readCopy =>
    (...copy) => {
      const key = JSON.stringify([version, ...copy])
      const read = reads.get(key) ?? readCopy(...copy)
      reads.set(key, read)
      return read
    }
}

const copyDetails = (plan: MeetingPlan) =>
  plan.kind === 'meeting'
    ? plan
    : 'reconcile' in plan
      ? plan.reconcile
      : undefined

const meetingAuthor = (item: BrainItem | null) =>
  item?.origin.actor._tag === 'Human' ? item.origin.actor.userId : undefined

const meetingVisibility = (item: NewBrainItem, approved: boolean) => {
  const attendeeUserIds = [...new Set(meetingAudience(item))].sort()
  return {
    ...item,
    attendeeUserIds,
    scope: approved ? orgScope() : membersScope(attendeeUserIds),
  }
}

const attendeeKeys = (item: Pick<BrainItem, 'attendeeUserIds'> | null) =>
  new Map(meetingAudience(item).map((id) => [personSourceKey(id), id]))

/** Records each Person in `relinked` before changing their link. */
const reconcileAttendees = Effect.fn('BrainMeeting.reconcileAttendees')(
  function* (
    { brain, workspaceId, sync }: MeetingStore,
    meetingId: ItemId,
    attendees: ReadonlyMap<string, string>,
    people: ReadonlyMap<string, ItemId>,
    relinked: Map<string, ItemId>,
  ) {
    const { items, edges } = yield* brain.neighborhood({
      tenantId: workspaceId,
      itemId: meetingId,
      edge: ATTENDED_BY,
      direction: 'outgoing',
      viewer: null,
    })
    const currentIds = new Set(edges.map((edge) => edge.to))
    const known = new Map(relinked)
    for (const [id, to] of people) known.set(personSourceKey(id), to)
    for (const person of items) {
      const key = person.canonical?.value ?? ''
      if (!currentIds.has(person.id) || attendees.has(key)) continue
      relinked.set(key, person.id)
      yield* brain.unlinkItems({
        tenantId: workspaceId,
        from: meetingId,
        to: person.id,
        edge: ATTENDED_BY,
      })
    }
    for (const [key, to] of known) {
      const userId = attendees.get(key)
      if (userId === undefined || currentIds.has(to)) continue
      relinked.set(key, to)
      yield* brain.linkItems({
        tenantId: workspaceId,
        from: meetingId,
        to,
        edge: ATTENDED_BY,
        actor: { _tag: 'Human', userId: sync?.userId ?? userId },
      })
    }
  },
)

const meetingFilter = (workspaceId: WorkspaceId, key: string) =>
  and(
    eq(calendarMeeting.workspaceId, workspaceId),
    eq(calendarMeeting.meetingKey, key),
  )

/** Spreads out retries, since guests can sync the same Meeting at once. */
const retryConflicts = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.retry(effect, {
    while: (error) => error._tag === 'WriteConflict',
    times: 6,
    schedule: Schedule.jittered(Schedule.exponential('100 millis')),
  })

const meetingConflict = () =>
  new WriteConflict({ message: 'another save changed the Meeting' })

/** Fails a save whose sync lost its cursor or whose Meeting moved to another version. */
const guardMeeting = Effect.fn('BrainMeeting.guard')(function* (
  { db, workspaceId, sync }: MeetingStore,
  key: string,
  version: number,
  write: (tx: MeetingTransaction) => Promise<'conflict' | 'saved'>,
) {
  const outcome = yield* fromPromise(() =>
    db.transaction(async (tx) => {
      if (
        sync !== undefined &&
        !(await lockCalendarCursor(
          tx,
          { workspaceId, userId: sync.userId },
          sync.cursor,
        ))
      )
        return 'superseded' as const
      // A row to lock makes a first save and a restriction see each other.
      await tx
        .insert(calendarMeeting)
        .values({ workspaceId, meetingKey: key })
        .onConflictDoNothing()
      const [row] = await tx
        .select({ version: calendarMeeting.version })
        .from(calendarMeeting)
        .where(meetingFilter(workspaceId, key))
        .for('update')
      if (row?.version !== version) return 'conflict' as const
      return write(tx)
    }),
  )
  if (outcome === 'conflict') return yield* Effect.fail(meetingConflict())
  return outcome
})

/**
 * Changes a Meeting without holding a transaction open during Helix and Google
 * calls, unless the caller passes one: publication does, to keep its locks.
 * If another save gets in the way, this one starts over from fresh reads.
 *
 * Helix rejects a save over a Meeting that changed since it was read. That
 * misses a Meeting that was deleted since, and a member's calendar copy that
 * was cancelled or confirmed. For those, a save that takes access away moves
 * the Meeting to its next version, after checking the copies it relied on.
 */
export const updateMeeting = Effect.fn('BrainMeeting.update')(function* <
  Copy,
  E extends { readonly _tag: string },
>(
  store: MeetingStore,
  key: string,
  readCopies: (db: Pick<Db, 'select'>) => PromiseLike<readonly Copy[]>,
  decide: (
    stored: StoredMeeting,
    copies: readonly Copy[],
  ) => Effect.Effect<MeetingChange, E>,
) {
  const { db, brain, workspaceId } = store
  // A save that starts over may have left links that contradict the other save.
  const relinked = new Map<string, ItemId>()
  let unconfirmed = false
  const attempt = Effect.gen(function* () {
    // Reading the version first makes any later restriction fail this save.
    const [
      row = {
        approved: false,
        detachedFiles: [],
        version: 0,
        attendeesIncomplete: false,
        pendingUserIds: null,
        attendeeUserIds: null,
      },
    ] = yield* fromPromise(() =>
      db
        .select({
          approved: publishedAttachment(db, workspaceId, key),
          detachedFiles: detachedApprovalFiles(db, workspaceId, key),
          version: calendarMeeting.version,
          attendeesIncomplete: calendarMeeting.attendeesIncomplete,
          pendingUserIds: calendarMeeting.pendingUserIds,
          attendeeUserIds: calendarMeeting.attendeeUserIds,
        })
        .from(calendarMeeting)
        .where(meetingFilter(workspaceId, key)),
    )
    const stored = yield* brain.readNoteByCanonicalKey({
      tenantId: workspaceId,
      key,
      type: 'meeting',
    })
    const copies = yield* fromPromise(() => readCopies(db))
    const change = yield* decide({ ...row, item: stored, unconfirmed }, copies)

    if (change.refreshVisibility) {
      if (!stored || !meetingAudience(stored).length)
        return yield* Effect.fail(
          new PublishedMeetingGone({
            message: 'a save removed the Meeting during publication',
          }),
        )
      yield* brain.addItem(meetingVisibility(stored, row.approved), {
        ifRevision: stored.revision ?? '',
      })
      return processed
    }

    // A save that reattaches a file must not inherit its earlier decision, so
    // that cleanup runs first. Other cleanup waits for this save to land, so a
    // Helix failure there cannot hold back a decline or expiry.
    const reattaches = new Set(change.notes?.fileIds ?? [])
    for (const fileId of row.detachedFiles)
      if (reattaches.has(fileId)) yield* detachSnapshot(store, fileId, key)
    const cleanUp = (fileIds: readonly string[]) =>
      Effect.forEach(
        [...new Set(fileIds)].filter((fileId) => !reattaches.has(fileId)),
        (fileId) => detachSnapshot(store, fileId, key),
        { discard: true },
      )

    const deletes = change.item === null && stored !== null
    // A save that committed a detach can fail before its Meeting write, which
    // leaves the Meeting `org` scoped with no published attachment. Any later
    // save restores attendee-only visibility, even one that changes nothing.
    const repairs =
      change.item === undefined &&
      stored?.scope?.kind === 'org' &&
      !row.approved
    const { attendeesIncomplete = row.attendeesIncomplete } = change
    const nextAudience = change.item ? meetingAudience(change.item) : undefined
    const narrows =
      deletes ||
      (nextAudience !== undefined &&
        meetingAudience(stored).some((id) => !nextAudience.includes(id)))
    // With no Meeting left, its attachments, including a reservation whose
    // Meeting never published, must stop limiting shared notes.
    const gone = change.item === null || (!change.item && stored === null)
    const retires =
      gone &&
      !deletes &&
      (yield* fromPromise(() =>
        db
          .select({ fileId: meetingNotes.fileId })
          .from(meetingNotes)
          .where(notesMeetingFilter(workspaceId, key))
          .limit(1),
      )).length > 0
    // Read after the version, so a concurrent reservation fails the guard.
    const notesRows =
      change.notes === undefined
        ? []
        : yield* fromPromise(() =>
            db
              .select()
              .from(meetingNotes)
              .where(notesMeetingFilter(workspaceId, key)),
          )
    const reserved = new Set(
      notesRows.filter((row) => !row.detaching).map((row) => row.fileId),
    )
    const notesLead = change.notes
    const reservesNotes =
      notesLead !== undefined &&
      (notesRows.some(
        (row) =>
          row.detaching || row.organizerUserId !== notesLead.organizerUserId,
      ) ||
        reserved.size !== new Set(notesLead.fileIds).size ||
        notesLead.fileIds.some((fileId) => !reserved.has(fileId)))
    const movesLead =
      notesLead !== undefined &&
      notesRows.some(
        (row) =>
          row.leadUserId !== notesLead.leadUserId ||
          row.calendarKey !== notesLead.calendarKey ||
          row.googleEventId !== notesLead.googleEventId ||
          row.occurredAt?.getTime() !== notesLead.occurredAt.getTime(),
      )
    const restricts =
      change.restricts ||
      reservesNotes ||
      narrows ||
      retires ||
      attendeesIncomplete !== row.attendeesIncomplete
    let { version } = row
    /** `pending` replaces the fenced audience; undefined leaves it alone. */
    const restrict = async (
      tx: MeetingTransaction,
      pending?: readonly string[] | null,
    ) => {
      await tx
        .update(calendarMeeting)
        .set({
          version: version + 1,
          attendeesIncomplete,
          ...(pending !== undefined && {
            pendingUserIds: pending === null ? null : [...pending],
          }),
        })
        .where(meetingFilter(workspaceId, key))
    }
    // Whether notes reconciliation must use this save's audience before its
    // Meeting write lands: it removes members, or attaches a file that another
    // Meeting's audience already limits.
    let fenced = false
    // A pending audience can belong to a save whose Meeting write is still in
    // flight, so this save never widens it. Once this save's own Meeting write
    // lands, that other write fails on its Brain revision and starts over, so
    // the final guard may clear it.
    const carried = row.pendingUserIds
    const writes = Boolean(change.item) || deletes
    const clears = writes && carried !== null

    let approved = row.approved
    if (change.item || deletes || restricts || repairs) {
      const guarded = yield* guardMeeting(store, key, version, async (tx) => {
        fenced = narrows
        const fileIds = reservesNotes ? (change.notes?.fileIds ?? []) : []
        if (!fenced && fileIds.length > 0) {
          const attached = await tx
            .select({
              meetingKey: meetingNotes.meetingKey,
              fileId: meetingNotes.fileId,
            })
            .from(meetingNotes)
            .where(
              and(
                eq(meetingNotes.workspaceId, workspaceId),
                inArray(meetingNotes.fileId, [...fileIds]),
                eq(meetingNotes.detaching, false),
              ),
            )
          const own = new Set(
            attached
              .filter((row) => row.meetingKey === key)
              .map((row) => row.fileId),
          )
          fenced = attached.some(
            (row) => row.meetingKey !== key && !own.has(row.fileId),
          )
        }
        if (restricts) {
          const latest = await readCopies(tx)
          if (JSON.stringify(latest) !== JSON.stringify(copies))
            return 'conflict'
          await restrict(
            tx,
            fenced
              ? (nextAudience ?? []).filter(
                  (id) => carried === null || carried.includes(id),
                )
              : undefined,
          )
        }
        const keeps = reservesNotes ? (change.notes?.fileIds ?? []) : null
        // A notes save locks its file before writing the attachment row, so
        // the attachments this save detaches are locked before any row write.
        const attachedFiles =
          gone || keeps !== null || fenced
            ? (
                await tx
                  .select({ fileId: meetingNotes.fileId })
                  .from(meetingNotes)
                  .where(
                    and(
                      notesMeetingFilter(workspaceId, key),
                      eq(meetingNotes.detaching, false),
                    ),
                  )
              ).map((row) => row.fileId)
            : []
        const detaching = attachedFiles.filter(
          (fileId) => gone || (keeps !== null && !keeps.includes(fileId)),
        )
        // A pending audience cut must serialize with publication even when
        // Calendar keeps every attachment.
        await lockNotesFiles(tx, workspaceId, [
          ...attachedFiles,
          ...(keeps ?? []),
        ])
        // Reservations are visible before any Brain write can narrow shared
        // notes, and a detach commits before reconciliation widens them.
        if (change.notes !== undefined && reservesNotes) {
          const { fileIds, ...lead } = change.notes
          if (fileIds.length > 0)
            await tx
              .insert(meetingNotes)
              .values(
                fileIds.map((fileId) => ({
                  workspaceId,
                  meetingKey: key,
                  fileId,
                  ...lead,
                })),
              )
              .onConflictDoUpdate({
                target: [
                  meetingNotes.workspaceId,
                  meetingNotes.meetingKey,
                  meetingNotes.fileId,
                ],
                // A restored attachment needs a fresh review. Its live
                // Document may be gone, and an export of the same version
                // requests that review only through a newer checkpoint.
                set: {
                  detaching: false,
                  organizerUserId: lead.organizerUserId,
                  modifiedTime: sql`case when ${meetingNotes.detaching} then null else ${meetingNotes.modifiedTime} end`,
                },
              })
          await tx
            .update(meetingNotes)
            .set({ detaching: true })
            .where(
              and(
                notesMeetingFilter(workspaceId, key),
                fileIds.length === 0
                  ? undefined
                  : notInArray(meetingNotes.fileId, [...fileIds]),
              ),
            )
        }
        if (reservesNotes && approved) {
          const [current] = await tx
            .select({ approved: publishedAttachment(tx, workspaceId, key) })
            .from(calendarMeeting)
            .where(meetingFilter(workspaceId, key))
          approved = current?.approved ?? false
        }
        if (gone)
          await tx
            .update(meetingNotes)
            .set({ detaching: true })
            .where(notesMeetingFilter(workspaceId, key))
        for (const fileId of detaching) {
          await leavePendingReview(tx, workspaceId, fileId, key)
          if (stored) {
            for (const suffix of ['', '#approved'])
              await retireDecisionProposals(
                tx,
                workspaceId,
                `gdrive:${fileId}${suffix}`,
                undefined,
                stored.id,
              )
          }
        }
        return 'saved'
      })
      if (guarded === 'superseded') return superseded
      if (restricts) version += 1
    }

    // A Meeting write publishes only after notes fit this or an earlier fence.
    if (fenced || clears) yield* narrowMeetingNotes(store, key)

    let item = stored
    const ifRevision = stored === null ? null : (stored.revision ?? '')
    if (change.item) {
      item = yield* brain.addItem(meetingVisibility(change.item, approved), {
        ifRevision,
      })
      unconfirmed ||= stored === null
    } else if (deletes) {
      yield* brain.deleteMeeting({
        tenantId: workspaceId,
        itemId: stored.id,
        ifRevision: stored.revision ?? '',
      })
      item = null
    } else if (repairs && stored !== null) {
      item = yield* brain.addItem(meetingVisibility(stored, approved), {
        ifRevision,
      })
    }

    if (item !== null && (change.people !== undefined || relinked.size > 0)) {
      const attendees = attendeeKeys(change.item ?? item)
      yield* reconcileAttendees(
        store,
        item.id,
        attendees,
        change.people ?? new Map(),
        relinked,
      )
      if (relinked.size > 0) {
        const latest = attendeeKeys(
          yield* brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: key,
            type: 'meeting',
          }),
        )
        for (const person of relinked.keys()) {
          if (latest.has(person) !== attendees.has(person))
            return yield* Effect.fail(meetingConflict())
        }
      }
    }

    const versions = yield* reconcileMeetingNotes(store, key, {
      restricts: Boolean(restricts),
    })

    const audience = meetingAudience(item)
    const attendanceChanged =
      row.attendeeUserIds === null ||
      audience.length !== row.attendeeUserIds.length ||
      audience.some((id) => !row.attendeeUserIds?.includes(id))
    const { eventLinks, notes } = change
    // A retry finds its reservation committed, so review coverage of every
    // attached version is reconciled, not only new reservations. Requesting a
    // review is idempotent.
    const reviews = (notes?.fileIds ?? []).filter((id) => versions.has(id))
    if (
      !attendanceChanged &&
      eventLinks === undefined &&
      reviews.length === 0 &&
      !deletes &&
      !reservesNotes &&
      !movesLead &&
      !retires &&
      !fenced &&
      !clears
    ) {
      yield* cleanUp(row.detachedFiles)
      return processed
    }
    const detached: string[] = []
    const guarded = yield* guardMeeting(store, key, version, async (tx) => {
      if (attendanceChanged)
        await tx
          .update(calendarMeeting)
          .set({ attendeeUserIds: [...audience] })
          .where(meetingFilter(workspaceId, key))
      if (restricts || clears)
        await restrict(tx, fenced || clears ? null : undefined)
      if (deletes) {
        await tx
          .update(calendarEventLink)
          .set({ meetingItemId: null })
          .where(meetingLinksFilter(workspaceId, key))
      }
      await eventLinks?.(tx, item?.id ?? null)
      const removals = await tx
        .select({
          fileId: meetingNotes.fileId,
          modifiedTime: meetingNotes.modifiedTime,
        })
        .from(meetingNotes)
        .where(
          and(
            notesMeetingFilter(workspaceId, key),
            eq(meetingNotes.detaching, true),
          ),
        )
      await lockNotesFiles(tx, workspaceId, [
        ...reviews,
        ...removals.map((row) => row.fileId),
      ])
      for (const fileId of reviews) {
        const version = versions.get(fileId)
        if (version) await reviewNewAttachment(tx, workspaceId, fileId, version)
      }
      if (notes !== undefined && notes.fileIds.length > 0) {
        const { fileIds, ...lead } = notes
        await tx
          .update(meetingNotes)
          .set(lead)
          .where(
            and(
              notesMeetingFilter(workspaceId, key),
              inArray(meetingNotes.fileId, [...fileIds]),
            ),
          )
      }
      // Reconciliation above has unlinked these files and dropped them from
      // every shared audience. A newer lead's reattachment clears the flag.
      await tx
        .delete(meetingNotes)
        .where(
          and(
            notesMeetingFilter(workspaceId, key),
            eq(meetingNotes.detaching, true),
          ),
        )
      for (const row of removals) {
        const { fileId } = row
        detached.push(fileId)
        await notifyRemovedAttachment(tx, workspaceId, key, row)
      }
      return 'saved'
    })
    if (guarded === 'superseded') return superseded
    // Notes above still read the pending audience this guard cleared. Members
    // it held back regain access only from fresh reads, retried on their own
    // so a conflict here does not repeat the restriction.
    if (clears)
      yield* retryConflicts(
        reconcileMeetingNotes(store, key, { restricts: false }),
      )
    yield* cleanUp([...row.detachedFiles, ...detached])
    return processed
  })
  return yield* retryConflicts(attempt)
})

/**
 * Narrows a Meeting to the members who keep access, or deletes it when nobody
 * does. It saves an unchanged audience too, so a save that is about to add one
 * of the others starts over.
 */
export const keepMembers = (
  item: BrainItem,
  keeps: (userId: string) => boolean,
): MeetingChange => {
  const audience = meetingAudience(item).filter(keeps)
  return audience.length === 0
    ? { item: null }
    : {
        restricts: true,
        item: { ...item, attendeeUserIds: audience },
        people: new Map(),
      }
}

const declined = (plan: MeetingPlan) =>
  plan.kind === 'skip' && plan.reason === 'syncing_member_declined'

const oversized = (plan: MeetingPlan) =>
  plan.kind === 'skip' && plan.reason === 'too_many_members'

const meetingKey = (plan: MeetingPlan) =>
  'key' in plan ? plan.key : copyDetails(plan)?.key

const organizerCopy = (plan: MeetingPlan) =>
  'isOrganizer' in plan
    ? plan.isOrganizer
    : copyDetails(plan)?.isOrganizer === true

type Confirmation = {
  audience: ReadonlySet<string>
  details?: NonNullable<ReturnType<typeof copyDetails>>
  active: boolean
}

/**
 * Resolves the lead and confirms access. A Google listing can predate a
 * revocation, so new access to a Meeting that exists or ever restricted a
 * member needs a live read.
 */
async function confirmMembers(
  input: MeetingWrite,
  key: string,
  { item: stored, version, unconfirmed }: StoredMeeting,
  copies: readonly CalendarCopy[],
  nonMembers: ReadonlySet<string>,
): Promise<Confirmation> {
  const { userId, organizerUserId, plan, readCopy, cursor, googleEventId } =
    input
  const author = meetingAuthor(stored)
  const current = new Set(meetingAudience(stored))
  const page = copyDetails(plan)
  const activeCopies = copies.filter(
    (copy) => !copy.cancelled && copy.meetingItemId !== null,
  )
  // An incomplete list cannot show who lost their invite, so each member's own
  // recently synced copy has to vouch for them.
  const selfConfirmed = new Set(
    activeCopies.filter((copy) => copy.fresh).map((copy) => copy.userId),
  )
  if (declined(plan)) {
    current.delete(userId)
    if (author === userId && page) {
      const invited = page.attendeesIncomplete
        ? selfConfirmed
        : new Set(page.memberUserIds)
      for (const id of current) {
        if (!invited.has(id)) current.delete(id)
      }
    }
    return { audience: current, active: false }
  }

  const unchanged = { audience: current, active: false }
  const own = copies.find(
    (copy) => copy.userId === userId && copy.googleEventId === googleEventId,
  )
  if (plan.kind === 'meeting' && own === undefined) return unchanged

  const activeMembers = new Set(activeCopies.map((copy) => copy.userId))
  const excluded = new Set(
    copies
      .filter((copy) => copy.cancelled && !activeMembers.has(copy.userId))
      .map((copy) => copy.userId),
  )
  let otherLead: MeetingPlan | undefined
  for (const id of new Set([organizerUserId, author])) {
    if (id === userId) {
      if (id === author || organizerCopy(plan)) break
      continue
    }
    const copy = copies.find(
      (row) =>
        row.userId === id &&
        !row.cancelled &&
        (row.meetingItemId !== null || id === author),
    )
    if (copy === undefined) continue
    const live = await readCopy(
      copy.userId,
      copy.calendarKey,
      copy.googleEventId,
    )
    if (live?.kind === 'cancel' && live.googleEventId === copy.googleEventId) {
      excluded.add(copy.userId)
      continue
    }
    if (live === null || meetingKey(live) !== key) continue
    if (id !== author && !organizerCopy(live)) continue
    if (declined(live)) {
      excluded.add(copy.userId)
      continue
    }
    otherLead = live
    break
  }

  const readOwn = async () => {
    const live = await readCopy(userId, cursor.calendarKey, googleEventId)
    return live !== null && meetingKey(live) === key && !declined(live)
      ? live
      : undefined
  }

  if (otherLead !== undefined) {
    if (plan.kind !== 'meeting') return unchanged
    const lead = copyDetails(otherLead)
    const canJoin =
      !current.has(userId) &&
      current.size < MAX_MEMBERS_SCOPE_USER_IDS &&
      plan.memberUserIds.includes(userId) &&
      !nonMembers.has(userId) &&
      (lead?.attendeesIncomplete || lead?.memberUserIds.includes(userId))
    if (own?.cancelled || canJoin || stored?.summary === CANCELLED_SUMMARY) {
      const live = await readOwn()
      if (live?.kind !== 'meeting') return unchanged
      if (canJoin && live.memberUserIds.includes(userId)) current.add(userId)
    }
    return { audience: current, active: true }
  }

  // A skipped page can reconcile its own Meeting without taking over another.
  if (plan.kind !== 'meeting' && author !== userId && !organizerCopy(plan))
    return unchanged
  if (oversized(plan)) return { audience: new Set(), active: false }
  if (page === undefined) return unchanged

  const audienceFrom = (details: typeof page) => {
    if (details.attendeesIncomplete) {
      const audience = new Set(
        [...current].filter(
          (id) => id === userId || (selfConfirmed.has(id) && !excluded.has(id)),
        ),
      )
      if (
        !details.memberUserIds.includes(userId) ||
        nonMembers.has(userId) ||
        excluded.has(userId)
      ) {
        audience.delete(userId)
      } else if (audience.size < MAX_MEMBERS_SCOPE_USER_IDS) {
        audience.add(userId)
      }
      return audience
    }
    return new Set(
      details.memberUserIds.filter(
        (id) => !nonMembers.has(id) && !excluded.has(id),
      ),
    )
  }

  let details = page
  let audience = audienceFrom(page)
  const changesLead = stored !== null && author !== userId
  if (
    own?.cancelled ||
    stored?.summary === CANCELLED_SUMMARY ||
    changesLead ||
    unconfirmed ||
    ((stored !== null || version > 0) &&
      [...audience].some((id) => !current.has(id)))
  ) {
    const live = await readOwn()
    if (live === undefined || (page.isOrganizer && !organizerCopy(live)))
      return unchanged
    if (oversized(live)) return { audience: new Set(), active: false }
    const latest = copyDetails(live)
    if (
      latest === undefined ||
      (plan.kind === 'meeting' && live.kind !== 'meeting' && stored === null)
    )
      return unchanged
    excluded.delete(userId)
    details = latest
    audience = audienceFrom(details)
  }
  return { audience, details, active: plan.kind === 'meeting' }
}

/** Persists a Meeting and reconciles its attendee scope and links. */
export const writeMeeting = Effect.fn('BrainMeeting.write')(function* (
  input: MeetingWrite,
) {
  const { db, brain, workspaceId, userId, plan, cursor, googleEventId } = input
  if (plan.kind === 'cancel')
    return yield* cancelMeeting(input, plan.googleEventId)
  const key = meetingKey(plan)
  if (key === undefined) return processed

  const personIds = new Map<string, ItemId>()
  const nonMembers = new Set<string>()
  const loadPeople = (ids: readonly string[]) =>
    Effect.forEach(
      ids,
      (id) =>
        writeBrainPerson({ db, brain, workspaceId, userId: id }).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              if (outcome.kind === 'written')
                personIds.set(id, outcome.person.id)
              else nonMembers.add(id)
            }),
          ),
        ),
      { discard: true },
    )
  const candidate = copyDetails(plan)
  if (candidate !== undefined && !declined(plan)) {
    const eligible =
      candidate.attendeesIncomplete || !candidate.isOrganizer
        ? candidate.memberUserIds.filter((id) => id === userId)
        : candidate.memberUserIds
    yield* retryConflicts(loadPeople(eligible))
  }

  if (plan.kind === 'meeting') {
    // Commit the key before Helix can persist a Meeting without its Postgres link.
    const reserved = yield* fromPromise(() =>
      db.transaction(async (tx) => {
        if (!(await lockCalendarCursor(tx, input, cursor))) return superseded
        const pending = { meetingKey: key, meetingItemId: null }
        await tx
          .insert(calendarEventLink)
          .values({ ...eventLinkKey(input), ...pending })
          .onConflictDoUpdate({
            target: eventLinkColumns,
            set: { ...pending, cancelled: false },
            setWhere: sql`${calendarEventLink.meetingKey} <> ${key}`,
          })
        return processed
      }),
    )
    if (reserved.kind === 'superseded') return reserved
  }

  const readAt = keepReads(input.readCopy)
  const decide = Effect.fn('BrainMeeting.decide')(function* (
    stored: StoredMeeting,
    copies: readonly CalendarCopy[],
  ) {
    const { item } = stored
    if (plan.kind === 'skip' && item === null) return {}
    const { details, active, ...confirmed } = yield* fromPromise(() =>
      confirmMembers(
        { ...input, readCopy: readAt(stored.version) },
        key,
        stored,
        copies,
        nonMembers,
      ),
    )
    const linkMembers =
      details?.attendeesIncomplete === false
        ? [...confirmed.audience]
        : (active || details !== undefined) &&
            (details ?? candidate)?.memberUserIds.includes(userId) &&
            confirmed.audience.has(userId)
          ? [userId]
          : []
    const missing = linkMembers.filter(
      (id) => !personIds.has(id) && !nonMembers.has(id),
    )
    yield* loadPeople(missing)
    const audience = [...confirmed.audience].filter(
      (id) => !missing.includes(id) || personIds.has(id),
    )
    if (audience.length === 0) return { item: null }

    const own = copies.find(
      (copy) => copy.userId === userId && copy.googleEventId === googleEventId,
    )
    const wholeAudience =
      details !== undefined ||
      (declined(plan) && meetingAuthor(item) === userId)
    const change: MeetingChange = {
      restricts: declined(plan),
      ...(details !== undefined && {
        notes: {
          fileIds: details.notesFileIds,
          leadUserId: userId,
          organizerUserId:
            details.organizerUserId &&
            audience.includes(details.organizerUserId)
              ? details.organizerUserId
              : null,
          calendarKey: cursor.calendarKey,
          googleEventId,
          occurredAt: new Date(details.occurredAt),
        },
      }),
      ...(wholeAudience && {
        attendeesIncomplete:
          (details ?? candidate)?.attendeesIncomplete ?? false,
      }),
      ...((details !== undefined ||
        declined(plan) ||
        linkMembers.length > 0) && {
        people: new Map(
          [...personIds].filter(([id]) => linkMembers.includes(id)),
        ),
      }),
      ...(active &&
        (own?.cancelled || own?.meetingItemId !== item?.id) && {
          eventLinks: (tx: MeetingTransaction, meetingItemId: ItemId | null) =>
            tx
              .update(calendarEventLink)
              .set({ meetingItemId, cancelled: false })
              .where(
                and(
                  meetingLinksFilter(workspaceId, key),
                  eq(calendarEventLink.userId, userId),
                  eq(calendarEventLink.calendarKey, cursor.calendarKey),
                  eq(calendarEventLink.googleEventId, googleEventId),
                ),
              ),
        }),
    }

    if (details !== undefined) {
      const origin =
        item !== null && meetingAuthor(item) === userId
          ? item.origin
          : {
              actor: { _tag: 'Human' as const, userId },
              at: yield* DateTime.now,
            }
      return {
        ...change,
        item: {
          tenantId: workspaceId,
          kind: Kind.make('note'),
          type: 'meeting' as const,
          label: details.title || '(No title)',
          summary: '',
          body: details.body,
          occurredAt: DateTime.makeUnsafe(details.occurredAt),
          canonical: { type: 'gcal', value: key },
          attendeeUserIds: audience,
          origin,
        },
      }
    }
    if (item === null) return {}
    const current = meetingAudience(item)
    const restored = active && item.summary === CANCELLED_SUMMARY
    // Saving a decline that changes nothing stops a save about to add the member.
    if (
      !restored &&
      !declined(plan) &&
      audience.length === current.length &&
      current.every((id) => audience.includes(id))
    )
      return change
    let body = item.body
    if (restored && body === CANCELLED_BODY_LINE) body = ''
    if (restored && body?.startsWith(CANCELLED_BODY_PREFIX)) {
      body = body.slice(CANCELLED_BODY_PREFIX.length)
    }
    return {
      ...change,
      item: {
        ...item,
        attendeeUserIds: audience,
        body,
        summary: restored ? '' : item.summary,
      },
    }
  })
  return yield* updateMeeting(
    { ...input, sync: input },
    key,
    (from) => currentCalendarCopies(from, workspaceId, key),
    decide,
  )
})
