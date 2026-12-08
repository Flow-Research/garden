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
import { and, eq, getTableColumns, ne, sql } from 'drizzle-orm'
import { DateTime, Effect, Exit, Schema } from 'effect'
import { writeBrainPerson } from '../brain-person'
import type { Db } from '../db'
import type { MeetingPlan } from './plan'
import {
  calendarIsFresh,
  lockCalendarCursor,
  type CalendarSourceCursor,
} from './sync-state'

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

export type MeetingTransaction = Parameters<Parameters<Db['transaction']>[0]>[0]

const processed = { kind: 'processed' } as const
const superseded = { kind: 'superseded' } as const

const meetingDatabaseError = (cause: unknown) =>
  new BrainMeetingDatabaseError({
    message: 'Failed to persist the calendar Meeting.',
    cause,
  })

/** Serializes writes of one Meeting across members until the transaction ends. */
export const lockMeeting = (
  tx: MeetingTransaction,
  workspaceId: WorkspaceId,
  meetingKey: string,
) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['garden.brain-meeting', workspaceId, meetingKey])}, 0))`,
  )

const withMeetingLock = Effect.fn('BrainMeeting.withLock')(function* <A>(
  input: MeetingWrite,
  meetingKey: string,
  write: (
    tx: MeetingTransaction,
  ) => Promise<Exit.Exit<A, HelixError | WriteConflict>>,
) {
  const result = yield* Effect.tryPromise({
    try: () =>
      input.db.transaction<
        Exit.Exit<A | typeof superseded, HelixError | WriteConflict>
      >(async (tx) => {
        await lockMeeting(tx, input.workspaceId, meetingKey)
        if (!(await lockCalendarCursor(tx, input, input.cursor))) {
          return Exit.succeed(superseded)
        }
        return write(tx)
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
const CANCELLED_BODY_PREFIX = `${CANCELLED_BODY_LINE}\n`
const ATTENDED_BY = 'ATTENDED_BY'

export const meetingLinksFilter = (workspaceId: WorkspaceId, key: string) =>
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

type CalendarCopy = Awaited<ReturnType<typeof currentCalendarCopies>>[number]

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
    if (copy === undefined || copy.cancelled) return Exit.succeed(processed)

    const existing = await Effect.runPromiseExit(
      copy.meetingItemId === null
        ? brain.readMeetingByCanonicalKey(workspaceId, copy.meetingKey)
        : brain.read(ItemId.make(copy.meetingItemId), workspaceId, null),
    )
    if (Exit.isFailure(existing)) return Exit.failCause(existing.cause)
    const item = existing.value
    if (
      item?.tenantId === workspaceId &&
      item.type === 'meeting' &&
      item.canonical?.value === copy.meetingKey &&
      item.summary !== CANCELLED_SUMMARY
    ) {
      const otherCopies = copies.filter((row) => row.userId !== userId)
      const uncheckedCopies = otherCopies.filter((row) => !row.cancelled)
      let cancelled =
        meetingAuthor(item) === userId ||
        (uncheckedCopies.length === 0 && otherCopies.length > 0)
      for (const other of uncheckedCopies) {
        const live = await input.readCopy(
          other.userId,
          other.calendarKey,
          other.googleEventId,
        )
        if (live === null || declined(live)) continue
        if (
          live.kind === 'cancel' &&
          live.googleEventId === other.googleEventId
        ) {
          cancelled = true
        } else if (meetingKey(live) === copy.meetingKey) {
          cancelled = false
          break
        }
      }

      const result = await Effect.runPromiseExit(
        Effect.gen(function* () {
          if (!cancelled) return yield* revokeAccess(input, item, [userId])
          const body = item.body ?? ''
          yield* brain.addItem(
            {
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
            'update',
          )
          return 'kept' as const
        }),
      )
      if (Exit.isFailure(result)) return Exit.failCause(result.cause)
      if (result.value === 'deleted') {
        await tx
          .update(calendarEventLink)
          .set({ meetingItemId: null })
          .where(meetingLinksFilter(workspaceId, link.meetingKey))
      }
    }
    await tx.update(calendarEventLink).set({ cancelled: true }).where(match)
    return Exit.succeed(processed)
  })
})

const copyDetails = (plan: MeetingPlan) =>
  plan.kind === 'meeting'
    ? plan
    : 'reconcile' in plan
      ? plan.reconcile
      : undefined

const meetingAuthor = (item: BrainItem | null) =>
  item?.origin.actor._tag === 'Human' ? item.origin.actor.userId : undefined

export const meetingAudience = (item: BrainItem | null): readonly string[] =>
  item?.scope?.kind === 'members' ? item.scope.userIds : []

type PersonIds = ReadonlyMap<string, ItemId>

const reconcileAttendees = Effect.fn('BrainMeeting.reconcileAttendees')(
  function* (
    {
      brain,
      workspaceId,
      userId,
    }: Pick<MeetingWrite, 'brain' | 'workspaceId' | 'userId'>,
    meetingId: ItemId,
    audience: ReadonlySet<string>,
    personIds: PersonIds,
    wholeAudience = false,
  ) {
    const { items, edges } = yield* brain.neighborhood({
      tenantId: workspaceId,
      itemId: meetingId,
      edge: ATTENDED_BY,
      direction: 'outgoing',
      viewer: null,
    })
    const currentIds = new Set(edges.map((edge) => edge.to))
    const attendeeKeys = new Set([...audience].map(personSourceKey))
    for (const person of items) {
      if (
        !currentIds.has(person.id) ||
        attendeeKeys.has(person.canonical?.value ?? '') ||
        (!wholeAudience && person.canonical?.value !== personSourceKey(userId))
      )
        continue
      yield* brain.unlinkItems({
        tenantId: workspaceId,
        from: meetingId,
        to: person.id,
        edge: ATTENDED_BY,
      })
    }
    for (const [id, to] of personIds) {
      if (!audience.has(id) || currentIds.has(to)) continue
      yield* brain.linkItems({
        tenantId: workspaceId,
        from: meetingId,
        to,
        edge: ATTENDED_BY,
        actor: { _tag: 'Human', userId },
      })
    }
  },
)

/** Removes members and their links from a Meeting, deleting it when nobody is left. */
export const revokeAccess = Effect.fn('BrainMeeting.revokeAccess')(function* (
  { brain, workspaceId }: Pick<MeetingWrite, 'brain' | 'workspaceId'>,
  item: BrainItem,
  userIds: readonly string[],
) {
  const current = meetingAudience(item)
  const audience = new Set(current.filter((id) => !userIds.includes(id)))
  if (audience.size === 0) {
    yield* brain.deleteMeeting({ tenantId: workspaceId, itemId: item.id })
    return 'deleted' as const
  }
  if (audience.size < current.length) {
    yield* brain.addItem(
      { ...item, scope: membersScope([...audience]) },
      'update',
    )
  }
  for (const userId of userIds) {
    yield* reconcileAttendees(
      { brain, workspaceId, userId },
      item.id,
      audience,
      new Map(),
    )
  }
  return 'kept' as const
})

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
 * Resolves the lead and confirms access at the Meeting lock. A Google listing
 * can predate a revocation, so new access to a known Meeting needs a live read.
 */
async function confirmMembers(
  input: MeetingWrite,
  key: string,
  stored: BrainItem | null,
  copies: readonly CalendarCopy[],
  nonMembers: ReadonlySet<string>,
  seenBefore: boolean,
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
    ((stored !== null || seenBefore) &&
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

/** Persists a Meeting and reconciles its attendee scope and links under the source-key lock. */
export const writeMeeting = Effect.fn('BrainMeeting.write')(function* (
  input: MeetingWrite,
) {
  const { db, brain, workspaceId, userId, plan } = input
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
    yield* loadPeople(eligible)
  }

  const match = meetingLinksFilter(workspaceId, key)
  let seenBefore = false
  if (plan.kind === 'meeting') {
    // Commit the key before Helix can persist a Meeting without its Postgres link.
    const reserved = yield* withMeetingLock(input, key, async (tx) => {
      const known = await tx
        .select({ attendeesIncomplete: calendarEventLink.attendeesIncomplete })
        .from(calendarEventLink)
        .where(match)
        .limit(1)
      seenBefore = known.length > 0
      const pending = {
        meetingKey: key,
        meetingItemId: null,
        attendeesIncomplete: known[0]?.attendeesIncomplete ?? false,
      }
      await tx
        .insert(calendarEventLink)
        .values({ ...eventLinkKey(input), ...pending })
        .onConflictDoUpdate({
          target: eventLinkColumns,
          set: { ...pending, cancelled: false },
          setWhere: sql`${calendarEventLink.meetingKey} <> ${key}`,
        })
      return Exit.succeed(processed)
    })
    if (reserved.kind === 'superseded') return reserved
  }

  const persist = withMeetingLock(
    input,
    key,
    async (
      tx,
    ): Promise<
      Exit.Exit<
        typeof processed | { kind: 'needs_people'; ids: string[] },
        HelixError | WriteConflict
      >
    > => {
      const existing = await Effect.runPromiseExit(
        brain.readMeetingByCanonicalKey(workspaceId, key),
      )
      if (Exit.isFailure(existing)) return Exit.failCause(existing.cause)
      const stored = existing.value
      if (plan.kind === 'skip' && stored === null)
        return Exit.succeed(processed)
      if (stored === null && !seenBefore) {
        // Another sync can create and delete the Meeting after the reservation.
        const reservations = await tx
          .select({ userId: calendarEventLink.userId })
          .from(calendarEventLink)
          .where(match)
          .limit(2)
        seenBefore = reservations.length > 1
      }
      const copies = await currentCalendarCopies(tx, workspaceId, key)
      const { audience, details, active } = await confirmMembers(
        input,
        key,
        stored,
        copies,
        nonMembers,
        seenBefore,
      )
      if (audience.size === 0) {
        if (stored === null) return Exit.succeed(processed)
        const deleted = await Effect.runPromiseExit(
          brain.deleteMeeting({ tenantId: workspaceId, itemId: stored.id }),
        )
        if (Exit.isSuccess(deleted))
          await tx
            .update(calendarEventLink)
            .set({ meetingItemId: null })
            .where(match)
        return Exit.map(deleted, () => processed)
      }

      const wholeAudience =
        details !== undefined ||
        (declined(plan) && meetingAuthor(stored) === userId)
      const linkMembers =
        details?.attendeesIncomplete === false
          ? [...audience]
          : (active || details !== undefined) &&
              (details ?? candidate)?.memberUserIds.includes(userId) &&
              audience.has(userId)
            ? [userId]
            : []
      const missing = linkMembers.filter(
        (id) => !personIds.has(id) && !nonMembers.has(id),
      )
      if (missing.length > 0)
        return Exit.succeed({ kind: 'needs_people', ids: missing })
      const changedPeople = new Map(
        [...personIds].filter(([id]) => linkMembers.includes(id)),
      )
      const result = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const scope = membersScope([...audience])
          const restored = active && stored?.summary === CANCELLED_SUMMARY
          let item = stored
          if (details !== undefined) {
            const origin =
              stored !== null && meetingAuthor(stored) === userId
                ? stored.origin
                : {
                    actor: { _tag: 'Human' as const, userId },
                    at: yield* DateTime.now,
                  }
            item = yield* brain.addItem(
              {
                tenantId: workspaceId,
                kind: Kind.make('note'),
                type: 'meeting',
                label: details.title || '(No title)',
                summary: '',
                body: details.body,
                occurredAt: DateTime.makeUnsafe(details.occurredAt),
                canonical: { type: 'gcal', value: key },
                scope,
                origin,
              },
              'update',
            )
          } else if (
            stored !== null &&
            (restored ||
              audience.size !== meetingAudience(stored).length ||
              meetingAudience(stored).some((id) => !audience.has(id)))
          ) {
            let body = stored.body
            if (restored && body === CANCELLED_BODY_LINE) body = ''
            if (restored && body?.startsWith(CANCELLED_BODY_PREFIX)) {
              body = body.slice(CANCELLED_BODY_PREFIX.length)
            }
            item = yield* brain.addItem(
              {
                ...stored,
                scope,
                body,
                summary: restored ? '' : stored.summary,
              },
              'update',
            )
          }
          if (item === null) return null
          if (
            details !== undefined ||
            declined(plan) ||
            linkMembers.length > 0
          ) {
            yield* reconcileAttendees(
              input,
              item.id,
              audience,
              changedPeople,
              wholeAudience,
            )
          }
          return item.id
        }),
      )
      if (Exit.isFailure(result)) return Exit.failCause(result.cause)
      if (wholeAudience) {
        const attendeesIncomplete =
          (details ?? candidate)?.attendeesIncomplete ?? false
        await tx
          .update(calendarEventLink)
          .set({ attendeesIncomplete })
          .where(
            and(
              match,
              ne(calendarEventLink.attendeesIncomplete, attendeesIncomplete),
            ),
          )
      }
      if (active && result.value !== null) {
        await tx
          .update(calendarEventLink)
          .set({ meetingItemId: result.value, cancelled: false })
          .where(
            and(
              match,
              eq(calendarEventLink.userId, userId),
              eq(calendarEventLink.calendarKey, input.cursor.calendarKey),
              eq(calendarEventLink.googleEventId, input.googleEventId),
            ),
          )
      }
      return Exit.succeed(processed)
    },
  )

  // The Person writer takes its own transaction. Recheck the lead after
  // releasing the Meeting lock to write Persons missing from the listed page.
  for (;;) {
    const outcome = yield* persist
    if (outcome.kind !== 'needs_people') return outcome
    yield* loadPeople(outcome.ids)
  }
})
