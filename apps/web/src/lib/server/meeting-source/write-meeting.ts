import {
  ItemId,
  Kind,
  type BrainItem,
  type WorkspaceId,
} from '@garden/brain/domain'
import {
  MAX_MEMBERS_SCOPE_USER_IDS,
  membersScope,
} from '@garden/brain/domain/scope'
import type { HelixError, WriteConflict } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { personSourceKey } from '@garden/brain/services/person'
import { calendarEventLink, calendarSyncState, member } from '@garden/db/schema'
import { and, eq, getTableColumns, isNotNull, isNull, sql } from 'drizzle-orm'
import { DateTime, Effect, Exit, Schema } from 'effect'
import { writeBrainPerson } from '../brain-person'
import type { Db } from '../db'
import { meetingHeading, type MeetingPlan } from './plan'
import { lockCalendarCursor, type CalendarSourceCursor } from './sync-state'

/** Reports a failure to look up an event link or complete the Meeting transaction. */
export class BrainMeetingDatabaseError extends Schema.TaggedError<BrainMeetingDatabaseError>()(
  'BrainMeetingDatabaseError',
  { message: Schema.String, cause: Schema.Defect() },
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
type MeetingWriteOutcome = typeof processed | typeof superseded

const meetingDatabaseError = (cause: unknown) =>
  new BrainMeetingDatabaseError({
    message: 'Failed to persist the calendar Meeting.',
    cause,
  })

const withMeetingLock = Effect.fn('BrainMeeting.withLock')(function* (
  input: MeetingWrite,
  meetingKey: string,
  write: (
    tx: MeetingTransaction,
  ) => Promise<Exit.Exit<void, HelixError | WriteConflict>>,
) {
  const result = yield* Effect.tryPromise({
    try: () =>
      input.db.transaction<
        Exit.Exit<MeetingWriteOutcome, HelixError | WriteConflict>
      >(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['garden.brain-meeting', input.workspaceId, meetingKey])}, 0))`,
        )
        if (!(await lockCalendarCursor(tx, input, input.cursor))) {
          return Exit.succeed(superseded)
        }
        return Exit.map(await write(tx), () => processed)
      }),
    catch: meetingDatabaseError,
  })
  return yield* result
})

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

const eventLinkColumns = [
  calendarEventLink.workspaceId,
  calendarEventLink.userId,
  calendarEventLink.calendarKey,
  calendarEventLink.googleEventId,
]

const CANCELLED_SUMMARY = 'Cancelled'
const CANCELLED_BODY_LINE = 'Status: cancelled'
const ATTENDED_BY = 'ATTENDED_BY'
const ATTENDEES_LINE = /\nAttendees: [^\n]*$/

const meetingLinksFilter = (workspaceId: WorkspaceId, key: string) =>
  and(
    eq(calendarEventLink.workspaceId, workspaceId),
    eq(calendarEventLink.meetingKey, key),
  )

const currentCalendarCopies = (
  tx: MeetingTransaction,
  workspaceId: WorkspaceId,
  key: string,
) =>
  tx
    .select(getTableColumns(calendarEventLink))
    .from(calendarEventLink)
    .innerJoin(
      calendarSyncState,
      and(
        eq(calendarSyncState.workspaceId, calendarEventLink.workspaceId),
        eq(calendarSyncState.userId, calendarEventLink.userId),
        eq(calendarSyncState.calendarKey, calendarEventLink.calendarKey),
      ),
    )
    .where(meetingLinksFilter(workspaceId, key))

const cancelMeeting = Effect.fn('BrainMeeting.cancel')(function* (
  input: MeetingWrite,
  googleEventId: string,
) {
  const { db, brain, workspaceId, userId, cursor } = input
  const match = and(
    eq(calendarEventLink.workspaceId, workspaceId),
    eq(calendarEventLink.userId, userId),
    eq(calendarEventLink.calendarKey, cursor.calendarKey),
    eq(calendarEventLink.googleEventId, googleEventId),
  )
  const [link] = yield* Effect.tryPromise({
    try: () => db.select().from(calendarEventLink).where(match).limit(1),
    catch: meetingDatabaseError,
  })
  if (link === undefined) return processed

  return yield* withMeetingLock(input, link.meetingKey, async (tx) => {
    const copies = await currentCalendarCopies(tx, workspaceId, link.meetingKey)
    const copy = copies.find(
      (row) => row.userId === userId && row.googleEventId === googleEventId,
    )
    if (copy === undefined || copy.cancelled) return Exit.succeed(undefined)

    const result = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const item = yield* copy.meetingItemId === null
          ? brain.readMeetingByCanonicalKey(workspaceId, copy.meetingKey)
          : brain.read(ItemId.make(copy.meetingItemId), workspaceId, null)
        if (
          item?.tenantId !== workspaceId ||
          item.type !== 'meeting' ||
          item.canonical?.value !== copy.meetingKey
        )
          return
        const otherMembers =
          item.scope?.kind === 'members'
            ? item.scope.userIds.filter((id) => id !== userId)
            : []
        const anotherCopyIsActive = copies.some(
          (row) =>
            row.meetingItemId !== null &&
            !row.cancelled &&
            otherMembers.includes(row.userId),
        )
        if (anotherCopyIsActive) {
          yield* brain.addItem(
            { ...item, scope: membersScope(otherMembers) },
            'update',
          )
          const { items, edges } = yield* brain.neighborhood({
            tenantId: workspaceId,
            itemId: item.id,
            edge: ATTENDED_BY,
            direction: 'outgoing',
            viewer: null,
          })
          const person = items.find(
            (target) =>
              target.type === 'person' &&
              target.canonical?.value === personSourceKey(userId),
          )
          if (person && edges.some((edge) => edge.to === person.id)) {
            yield* brain.unlinkItems({
              tenantId: workspaceId,
              from: item.id,
              to: person.id,
              edge: ATTENDED_BY,
            })
          }
          return
        }
        if (
          copy.meetingItemId === null &&
          item.scope?.kind === 'members' &&
          !item.scope.userIds.includes(userId)
        )
          return

        const body = item.body ?? ''
        yield* brain.addItem(
          {
            ...item,
            summary: CANCELLED_SUMMARY,
            body:
              body === CANCELLED_BODY_LINE ||
              body.startsWith(`${CANCELLED_BODY_LINE}\n`)
                ? body
                : [CANCELLED_BODY_LINE, body].filter(Boolean).join('\n'),
          },
          'update',
        )
      }),
    )
    if (Exit.isSuccess(result)) {
      await tx.update(calendarEventLink).set({ cancelled: true }).where(match)
    }
    return result
  })
})

const copyDetails = (plan: MeetingPlan) =>
  plan.kind === 'meeting'
    ? plan
    : 'reconcile' in plan
      ? plan.reconcile
      : undefined

/**
 * Returns the members that current Calendar copies allow into a known Meeting.
 * A listed page can predate a revocation, so additions need a fresh read. A
 * readable organizer copy decides. Without one, a guest vouches for themselves.
 */
async function confirmMembers(
  tx: MeetingTransaction,
  input: MeetingWrite,
  key: string,
  isOrganizer: boolean,
  stored: BrainItem | null,
  copies: readonly (typeof calendarEventLink.$inferSelect)[],
): Promise<readonly string[]> {
  const { workspaceId, userId, organizerUserId, readCopy } = input
  if (!isOrganizer) {
    // A guest's copy can name any organizer, so ask the Meeting's author first.
    const author =
      stored?.origin.actor._tag === 'Human'
        ? stored.origin.actor.userId
        : undefined
    for (const id of new Set([author, organizerUserId])) {
      const copy = copies.find(
        (row) => row.userId === id && id !== userId && !row.cancelled,
      )
      if (copy === undefined) continue
      const [membership] = await tx
        .select({ userId: member.userId })
        .from(member)
        .where(
          and(
            eq(member.organizationId, workspaceId),
            eq(member.userId, copy.userId),
          ),
        )
        .limit(1)
      if (membership === undefined) continue
      const plan = await readCopy(
        copy.userId,
        copy.calendarKey,
        copy.googleEventId,
      )
      if (plan === null) continue
      if ('key' in plan && plan.kind === 'skip') {
        if (plan.key === key && plan.isOrganizer) return []
        continue
      }
      const details = copyDetails(plan)
      if (details?.key === key && details.isOrganizer)
        return details.memberUserIds
    }
  }

  const own = await readCopy(
    userId,
    input.cursor.calendarKey,
    input.googleEventId,
  )
  const details = own === null ? undefined : copyDetails(own)
  if (details?.key !== key || details.isOrganizer !== isOrganizer) return []
  if (isOrganizer) return details.memberUserIds
  return own?.kind === 'meeting' ? [userId] : []
}

/** Checks that Google still has the syncing member's copy of this Meeting. */
async function hasActiveCopy(
  { userId, googleEventId, cursor, readCopy }: MeetingWrite,
  key: string,
  isOrganizer: boolean,
) {
  const copy = await readCopy(userId, cursor.calendarKey, googleEventId)
  return (
    copy !== null &&
    copyDetails(copy)?.key === key &&
    (isOrganizer || copy.kind === 'meeting')
  )
}

/** Loads the title and time that a Meeting's author shared with its other members. */
async function sharedDetails(
  tx: MeetingTransaction,
  workspaceId: WorkspaceId,
  key: string,
  { origin }: BrainItem,
) {
  if (origin.actor._tag !== 'Human') return undefined
  const [details] = await tx
    .select({
      title: calendarEventLink.sharedTitle,
      start: calendarEventLink.sharedStart,
    })
    .from(calendarEventLink)
    .where(
      and(
        meetingLinksFilter(workspaceId, key),
        eq(calendarEventLink.userId, origin.actor.userId),
        isNotNull(calendarEventLink.sharedStart),
      ),
    )
    .limit(1)
  return details?.title == null || details.start === null
    ? undefined
    : { title: details.title, start: details.start }
}

function restoreSharedDetails(
  { body: storedBody }: BrainItem,
  { title, start }: { title: string; start: string },
) {
  const body = storedBody ?? ''
  const cancelled =
    withoutCancelledLine(body) === body ? '' : `${CANCELLED_BODY_LINE}\n`
  const attendees = ATTENDEES_LINE.exec(body)?.[0] ?? ''
  return {
    label: title || '(No title)',
    occurredAt: DateTime.makeUnsafe(start),
    body: `${cancelled}${meetingHeading(title, start)}${attendees}`,
  }
}

const withoutCancelledLine = (body: string) =>
  body === CANCELLED_BODY_LINE
    ? ''
    : body.startsWith(`${CANCELLED_BODY_LINE}\n`)
      ? body.slice(CANCELLED_BODY_LINE.length + 1)
      : body

/**
 * Persists a Meeting and reconciles its links under the source-key lock. The
 * organizer's copy sets the details and whole audience. A guest's copy changes
 * only that guest's access, plus the details while nobody else can read them.
 * Those private details are replaced by the shared ones when another guest joins.
 */
export const writeMeeting = Effect.fn('BrainMeeting.write')(function* (
  input: MeetingWrite,
) {
  const { db, brain, workspaceId, userId, plan } = input
  if (plan.kind === 'cancel')
    return yield* cancelMeeting(input, plan.googleEventId)
  const candidate = copyDetails(plan)
  const key = 'key' in plan ? plan.key : candidate?.key
  if (key === undefined) return processed
  const isOrganizer =
    'isOrganizer' in plan ? plan.isOrganizer : candidate?.isOrganizer === true
  if (
    !isOrganizer &&
    plan.kind === 'skip' &&
    plan.reason !== 'syncing_member_declined'
  )
    return processed

  // Each Person takes its own lock. Release all of them before locking the Meeting.
  const people = yield* Effect.forEach(
    isOrganizer ? (candidate?.memberUserIds ?? []) : [userId],
    (memberId) =>
      writeBrainPerson({ db, brain, workspaceId, userId: memberId }).pipe(
        Effect.map((outcome) => ({ memberId, outcome })),
      ),
  )
  const personIds = new Map(
    people.flatMap(({ memberId, outcome }) =>
      outcome.kind === 'written'
        ? [[memberId, outcome.person.id] as const]
        : [],
    ),
  )
  if (personIds.size === 0 && (!isOrganizer || plan.kind === 'meeting'))
    return processed

  let seenBefore = false
  if (plan.kind === 'meeting') {
    // Commit the key before Helix can persist a Meeting without its Postgres link.
    const reserved = yield* withMeetingLock(input, key, async (tx) => {
      // Links outlive a deleted Meeting so that recreating it needs confirmation.
      const known = await tx
        .select({ userId: calendarEventLink.userId })
        .from(calendarEventLink)
        .where(meetingLinksFilter(workspaceId, key))
        .limit(1)
      seenBefore = known.length > 0
      const pending = {
        meetingKey: key,
        meetingItemId: null,
        sharedTitle: null,
        sharedStart: null,
      }
      await tx
        .insert(calendarEventLink)
        .values({ ...eventLinkKey(input), ...pending })
        .onConflictDoUpdate({
          target: eventLinkColumns,
          set: { ...pending, cancelled: false },
          setWhere: sql`${calendarEventLink.meetingKey} <> ${key}`,
        })
      return Exit.succeed(undefined)
    })
    if (reserved.kind === 'superseded') return reserved
  }

  return yield* withMeetingLock(input, key, async (tx) => {
    const existing = await Effect.runPromiseExit(
      brain.readMeetingByCanonicalKey(workspaceId, key),
    )
    if (Exit.isFailure(existing)) return existing
    const stored = existing.value
    if (plan.kind === 'skip' && stored === null) return Exit.succeed(undefined)

    const match = meetingLinksFilter(workspaceId, key)
    const copies = await currentCalendarCopies(tx, workspaceId, key)
    const activeMembers = new Set(
      copies
        .filter((row) => row.meetingItemId !== null && !row.cancelled)
        .map((row) => row.userId),
    )
    const cancelledMembers = new Set(
      copies
        .filter((row) => row.cancelled && !activeMembers.has(row.userId))
        .map((row) => row.userId),
    )
    if (plan.kind === 'meeting' && stored === null && !seenBefore) {
      // Another sync can create and delete the Meeting after the reservation.
      const reservations = await tx
        .select({ userId: calendarEventLink.userId })
        .from(calendarEventLink)
        .where(match)
        .limit(2)
      seenBefore = reservations.length > 1
    }
    const currentMembers = new Set(
      stored?.scope?.kind === 'members' ? stored.scope.userIds : [],
    )
    const isCurrent = (id: string) => currentMembers.has(id)
    let audience: readonly string[]
    if (isOrganizer) {
      audience = [...personIds.keys()].filter(
        (id) =>
          !cancelledMembers.has(id) ||
          (plan.kind === 'meeting' && id === userId),
      )
    } else {
      const others = [...currentMembers].filter((id) => id !== userId)
      audience = plan.kind === 'meeting' ? [...others, userId] : others
    }
    if (
      (stored !== null || seenBefore) &&
      audience.some((id) => !isCurrent(id))
    ) {
      const confirmed = await confirmMembers(
        tx,
        input,
        key,
        isOrganizer,
        stored,
        copies,
      )
      audience = audience.filter(
        (id) => isCurrent(id) || confirmed.includes(id),
      )
    }
    if (audience.length > MAX_MEMBERS_SCOPE_USER_IDS)
      audience = audience.filter(isCurrent)

    if (candidate === undefined || audience.length === 0) {
      if (stored === null) return Exit.succeed(undefined)
      const deleted = await Effect.runPromiseExit(
        brain.deleteMeeting({ tenantId: workspaceId, itemId: stored.id }),
      )
      if (Exit.isSuccess(deleted))
        await tx
          .update(calendarEventLink)
          .set({ meetingItemId: null, sharedTitle: null, sharedStart: null })
          .where(match)
      return deleted
    }

    const included = audience.includes(userId)
    const ownsDetails =
      isOrganizer || stored === null || (included && audience.length === 1)
    // A listed page can predate the cancellation, so clearing it needs a fresh read.
    const staysCancelled =
      stored?.summary === CANCELLED_SUMMARY &&
      (isOrganizer || included) &&
      !(await hasActiveCopy(input, key, isOrganizer))
    const reactivates = included && !staysCancelled
    const shared =
      stored !== null &&
      !ownsDetails &&
      currentMembers.size === 1 &&
      audience.length > 1
        ? await sharedDetails(tx, workspaceId, key, stored)
        : undefined
    const restored =
      stored === null || shared === undefined
        ? undefined
        : restoreSharedDetails(stored, shared)
    // A body without attendees records that the list is hidden. Only a guest who
    // created the Meeting and reads it alone can unhide it without the organizer.
    const ownsVisibility =
      ownsDetails &&
      (isOrganizer ||
        stored === null ||
        (stored.origin.actor._tag === 'Human' &&
          stored.origin.actor.userId === userId))
    const guestsHidden =
      candidate.guestsHidden ||
      (!ownsVisibility && !ATTENDEES_LINE.test(stored?.body ?? ''))
    const candidateBody = guestsHidden
      ? candidate.body.replace(ATTENDEES_LINE, '')
      : candidate.body
    const scope = membersScope(audience)
    // Save first, since the Helix write can persist details and then fail.
    if (ownsDetails)
      await tx
        .update(calendarEventLink)
        .set({
          sharedTitle: candidate.title,
          sharedStart: candidate.occurredAt,
        })
        .where(
          and(
            match,
            eq(calendarEventLink.userId, userId),
            eq(calendarEventLink.calendarKey, input.cursor.calendarKey),
            eq(calendarEventLink.googleEventId, input.googleEventId),
            // A guest's later edits are private.
            isOrganizer || stored === null
              ? undefined
              : isNull(calendarEventLink.sharedStart),
          ),
        )
    const result = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const actor = { _tag: 'Human' as const, userId }
        const at = yield* DateTime.now
        const storedBody = restored?.body ?? stored?.body ?? ''
        const keptBody = reactivates
          ? withoutCancelledLine(storedBody)
          : storedBody
        const meeting = yield* brain.addItem(
          ownsDetails
            ? {
                tenantId: workspaceId,
                kind: Kind.make('note'),
                type: 'meeting',
                label: candidate.title || '(No title)',
                summary: staysCancelled ? CANCELLED_SUMMARY : '',
                body: staysCancelled
                  ? `${CANCELLED_BODY_LINE}\n${candidateBody}`
                  : candidateBody,
                occurredAt: DateTime.makeUnsafe(candidate.occurredAt),
                canonical: { type: 'gcal', value: candidate.key },
                scope,
                origin:
                  stored !== null && !isOrganizer
                    ? stored.origin
                    : { actor, at },
              }
            : {
                ...stored,
                ...restored,
                summary: reactivates ? '' : stored.summary,
                body: guestsHidden
                  ? keptBody.replace(ATTENDEES_LINE, '')
                  : keptBody,
                scope,
              },
          'update',
        )
        const { edges } = yield* brain.neighborhood({
          tenantId: workspaceId,
          itemId: meeting.id,
          edge: ATTENDED_BY,
          direction: 'outgoing',
          viewer: null,
        })
        const currentIds = new Set(edges.map((edge) => edge.to))
        const attendeeIds = new Set(isOrganizer ? [] : currentIds)
        for (const [memberId, personId] of personIds) {
          if (audience.includes(memberId)) attendeeIds.add(personId)
          else attendeeIds.delete(personId)
        }
        // Links would show guests who else is invited.
        if (guestsHidden) attendeeIds.clear()
        for (const to of currentIds) {
          if (attendeeIds.has(to)) continue
          yield* brain.unlinkItems({
            tenantId: workspaceId,
            from: meeting.id,
            to,
            edge: ATTENDED_BY,
          })
        }
        for (const to of attendeeIds) {
          if (currentIds.has(to)) continue
          yield* brain.linkItems({
            tenantId: workspaceId,
            from: meeting.id,
            to,
            edge: ATTENDED_BY,
            actor,
          })
        }
        return meeting.id
      }),
    )
    if (Exit.isFailure(result)) return result
    if (plan.kind === 'skip' || staysCancelled) return Exit.succeed(undefined)
    if (!included) {
      await tx
        .update(calendarEventLink)
        .set({ cancelled: false })
        .where(
          and(
            match,
            eq(calendarEventLink.userId, userId),
            eq(calendarEventLink.calendarKey, input.cursor.calendarKey),
            eq(calendarEventLink.googleEventId, input.googleEventId),
            eq(calendarEventLink.cancelled, true),
          ),
        )
      return Exit.succeed(undefined)
    }

    const values = {
      meetingKey: candidate.key,
      meetingItemId: result.value,
      cancelled: false,
    }
    await tx
      .insert(calendarEventLink)
      .values({ ...eventLinkKey(input), ...values })
      .onConflictDoUpdate({
        target: eventLinkColumns,
        set: values,
      })
    return Exit.succeed(undefined)
  })
})
