import { WorkspaceId } from '@garden/brain/domain'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import {
  account,
  calendarEventLink as link,
  calendarMeeting as meeting,
  calendarSyncState as state,
  member,
} from '@garden/db/schema'
import { createGardenLogger } from '@garden/observability/logger'
import {
  and,
  eq,
  exists,
  getTableColumns,
  inArray,
  isNotNull,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import { Cause, Effect, Exit } from 'effect'
import type { Db } from '../db'
import { mirrorProviderId } from '../executor-engine/connection-mirror'
import { calendarIsFresh } from './sync-state'
import {
  BrainMeetingDatabaseError,
  eventLinkColumns,
  keepMembers,
  meetingLinksFilter,
  updateMeeting,
} from './write-meeting'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'calendar-access-expiry',
})

/** Matches Executor mirrors of a connected Google Calendar. */
export const connectedCalendar = and(
  eq(account.status, 'connected'),
  sql`starts_with(${account.providerId}, ${mirrorProviderId('google_calendar', '')})`,
)

/**
 * Whether a copy can no longer vouch for its member. A connected calendar whose
 * last attempt did not fail gets to sync first, so an outage on Garden's side
 * does not revoke access that the next sync would confirm.
 */
const lapsed = (db: Pick<Db, 'select'>) =>
  sql<boolean>`(${or(
    calendarIsFresh(new Date()),
    and(
      inArray(state.status, ['idle', 'syncing']),
      exists(
        db
          .select({ id: account.id })
          .from(account)
          .innerJoin(
            member,
            and(
              eq(member.organizationId, account.workspaceId),
              eq(member.userId, account.userId),
            ),
          )
          .where(
            and(
              eq(account.workspaceId, link.workspaceId),
              eq(account.userId, link.userId),
              connectedCalendar,
            ),
          ),
      ),
    ),
  )}) is not true`

/** Lists the copies that grant access to Meetings with an incomplete guest list. */
const selfConfirmingCopies = (db: Pick<Db, 'select'>, filter?: SQL) =>
  db
    .select({ ...getTableColumns(link), lapsed: lapsed(db) })
    .from(link)
    .innerJoin(
      meeting,
      and(
        eq(meeting.workspaceId, link.workspaceId),
        eq(meeting.meetingKey, link.meetingKey),
        eq(meeting.attendeesIncomplete, true),
      ),
    )
    .leftJoin(
      state,
      and(
        eq(state.workspaceId, link.workspaceId),
        eq(state.userId, link.userId),
        eq(state.calendarKey, link.calendarKey),
      ),
    )
    .where(and(isNotNull(link.meetingItemId), filter))
    .orderBy(...eventLinkColumns)

const databaseError = (cause: unknown) =>
  new BrainMeetingDatabaseError({
    message: 'Failed to expire Meeting access.',
    cause,
  })

const expireMeeting = Effect.fn('BrainMeeting.expire')(function* (
  db: Db,
  brain: BrainShape,
  workspaceId: WorkspaceId,
  meetingKey: string,
) {
  const linked = meetingLinksFilter(workspaceId, meetingKey)
  yield* updateMeeting(
    { db, brain, workspaceId },
    meetingKey,
    (from) => selfConfirmingCopies(from, linked),
    ({ item }, copies) => {
      const expired = copies.filter((copy) => copy.lapsed)
      if (expired.length === 0) return Effect.succeed({})
      const confirmed = new Set(
        copies.filter((copy) => !copy.lapsed).map((copy) => copy.userId),
      )
      return Effect.succeed({
        restricts: true,
        ...(item === null ? {} : keepMembers(item, (id) => confirmed.has(id))),
        // Clearing the item ID keeps the next run from expiring a copy again.
        eventLinks: (tx) =>
          tx
            .update(link)
            .set({ meetingItemId: null })
            .where(
              and(
                linked,
                or(
                  ...(item === null ? copies : expired).map((copy) =>
                    and(
                      eq(link.userId, copy.userId),
                      eq(link.calendarKey, copy.calendarKey),
                      eq(link.googleEventId, copy.googleEventId),
                    ),
                  ),
                ),
              ),
            ),
      })
    },
  )
})

/**
 * Revokes access to Meetings with an incomplete guest list from members whose
 * own Calendar copy has not synced for 24 hours. No event change triggers that,
 * so the sync schedule runs it. A failed Meeting is retried on the next run.
 */
export const expireMeetingAccess = Effect.fn('BrainMeeting.expireAccess')(
  function* (db: Db) {
    const brain = yield* Brain
    const copies = yield* Effect.tryPromise({
      try: () => selfConfirmingCopies(db, lapsed(db)),
      catch: databaseError,
    })
    const meetings = new Map(
      copies.map(({ workspaceId, meetingKey }) => [
        JSON.stringify([workspaceId, meetingKey]),
        { workspaceId: WorkspaceId.make(workspaceId), meetingKey },
      ]),
    )
    for (const { workspaceId, meetingKey } of meetings.values()) {
      const exit = yield* Effect.exit(
        expireMeeting(db, brain, workspaceId, meetingKey),
      )
      if (Exit.isSuccess(exit)) continue
      const error = Cause.squash(exit.cause)
      // Error messages can quote Calendar content, so log only the type.
      logger.error('calendar_access.expire_failed', {
        workspaceId,
        error:
          error instanceof Error && '_tag' in error
            ? error._tag
            : 'UnexpectedError',
      })
    }
  },
)
