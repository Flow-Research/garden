import { ItemId, Kind, type WorkspaceId } from '@garden/brain/domain'
import { membersScope } from '@garden/brain/domain/scope'
import type { HelixError, WriteConflict } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { personSourceKey } from '@garden/brain/services/person'
import { calendarEventLink, calendarSyncState, member } from '@garden/db/schema'
import { and, eq, getTableColumns, sql } from 'drizzle-orm'
import { DateTime, Effect, Exit, Schema } from 'effect'
import { writeBrainPerson } from '../brain-person'
import type { Db } from '../db'
import type { MeetingPlan } from './plan'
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
  organizer?: {
    userId: string
    confirmAttendees: (
      calendarKey: string,
      eventId: string,
      key: string,
    ) => Promise<readonly string[]>
  }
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

const CANCELLED_BODY_LINE = 'Status: cancelled'
const ATTENDED_BY = 'ATTENDED_BY'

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
            summary: 'Cancelled',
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

/** Persists a Meeting and reconciles its links under the source-key lock. */
export const writeMeeting = Effect.fn('BrainMeeting.write')(function* (
  input: MeetingWrite,
) {
  const { db, brain, workspaceId, userId, plan, organizer } = input
  if (plan.kind === 'cancel')
    return yield* cancelMeeting(input, plan.googleEventId)
  const candidate =
    plan.kind === 'meeting'
      ? plan
      : 'reconcile' in plan
        ? plan.reconcile
        : undefined
  const key = 'key' in plan ? plan.key : candidate?.key
  if (key === undefined) return processed

  // Each Person takes its own lock. Release all of them before locking the Meeting.
  const people = yield* Effect.forEach(
    candidate?.memberUserIds ?? [],
    (memberId) =>
      writeBrainPerson({ db, brain, workspaceId, userId: memberId }).pipe(
        Effect.map((outcome) => ({ memberId, outcome })),
      ),
  )
  const matchedAttendees = people.flatMap(({ memberId, outcome }) =>
    outcome.kind === 'written'
      ? [{ memberId, personId: outcome.person.id }]
      : [],
  )
  if (plan.kind === 'meeting' && matchedAttendees.length === 0) return processed

  if (plan.kind === 'meeting') {
    // Commit the key before Helix can persist a Meeting without its Postgres link.
    const reserved = yield* withMeetingLock(input, key, async (tx) => {
      const pending = { meetingKey: key, meetingItemId: null }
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
    let attendees = matchedAttendees.filter(
      ({ memberId }) =>
        !cancelledMembers.has(memberId) ||
        (plan.kind === 'meeting' && memberId === userId),
    )
    const currentMembers = new Set(
      stored?.scope?.kind === 'members' ? stored.scope.userIds : [],
    )
    if (
      stored !== null &&
      attendees.some(({ memberId }) => !currentMembers.has(memberId))
    ) {
      let confirmed: readonly string[] = []
      if (organizer !== undefined) {
        const [membership] = await tx
          .select({ userId: member.userId })
          .from(member)
          .where(
            and(
              eq(member.organizationId, workspaceId),
              eq(member.userId, organizer.userId),
            ),
          )
          .limit(1)
        if (membership !== undefined) {
          const organizerCopy = copies.find(
            (row) =>
              row.userId === organizer.userId &&
              row.meetingItemId !== null &&
              !row.cancelled,
          )
          const source =
            organizer.userId === userId ? eventLinkKey(input) : organizerCopy
          if (source !== undefined)
            confirmed = await organizer.confirmAttendees(
              source.calendarKey,
              source.googleEventId,
              key,
            )
        }
      }
      attendees = attendees.filter(
        ({ memberId }) =>
          currentMembers.has(memberId) || confirmed.includes(memberId),
      )
    }

    if (candidate === undefined || attendees.length === 0) {
      if (stored === null) return Exit.succeed(undefined)
      const deleted = await Effect.runPromiseExit(
        brain.deleteMeeting({ tenantId: workspaceId, itemId: stored.id }),
      )
      if (Exit.isSuccess(deleted))
        await tx.delete(calendarEventLink).where(match)
      return deleted
    }

    const result = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const actor = { _tag: 'Human' as const, userId }
        const at = yield* DateTime.now
        const meeting = yield* brain.addItem(
          {
            tenantId: workspaceId,
            kind: Kind.make('note'),
            type: 'meeting',
            label: candidate.title || '(No title)',
            summary: '',
            body: candidate.body,
            occurredAt: DateTime.makeUnsafe(candidate.occurredAt),
            canonical: { type: 'gcal', value: candidate.key },
            scope: membersScope(attendees.map(({ memberId }) => memberId)),
            origin: { actor, at },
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
        const attendeeIds = new Set(attendees.map(({ personId }) => personId))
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
    if (plan.kind === 'skip') return Exit.succeed(undefined)
    if (!attendees.some(({ memberId }) => memberId === userId)) {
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
