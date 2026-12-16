import { and, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import type { Db } from '@garden/db/runtime'
import { calendarSyncState as state } from '@garden/db/schema'
import { calendarSyncStateSelectSchema } from '@garden/db/validation'

type CalendarState = typeof state.$inferSelect
type CalendarOwner = Pick<CalendarState, 'workspaceId' | 'userId'>
export type CalendarCursor = Pick<
  CalendarState,
  'calendarKey' | 'syncToken' | 'windowStart'
> & {
  runId: string
}
export type CalendarSourceCursor = CalendarCursor & { calendarKey: string }
type CalendarChange = Partial<
  Pick<
    CalendarState,
    | 'calendarKey'
    | 'syncToken'
    | 'windowStart'
    | 'status'
    | 'lastSyncedAt'
    | 'lastError'
  >
>

const hours24 = 24 * 60 * 60 * 1000
const hours48 = 2 * hours24
const days90 = 90 * hours24

export function calendarWindowStart(now: Date) {
  return new Date(now.getTime() - days90)
}

function staleBefore(now: Date) {
  return new Date(now.getTime() - hours24)
}

/**
 * Whether a member's Calendar synced recently enough to vouch for their access.
 * A calendar's first sync counts from when its window opened, so a Meeting it
 * has just joined survives until that sync finishes.
 */
export function calendarIsFresh(now: Date) {
  const cutoff = staleBefore(now)
  return sql<boolean>`(${or(
    gt(state.lastSyncedAt, cutoff),
    and(
      isNull(state.lastSyncedAt),
      gt(state.windowStart, calendarWindowStart(cutoff)),
    ),
  )}) is true`
}

/**
 * Whether a calendar that is no longer fresh may sync before its member loses
 * access. The status alone cannot end that wait, because a calendar stays idle
 * when its syncs cannot start and syncing when one gets stuck.
 */
export function calendarCanCatchUp(now: Date) {
  return and(
    inArray(state.status, ['idle', 'syncing']),
    gt(state.lastSyncedAt, new Date(now.getTime() - hours48)),
  )
}

function ownerFilter(owner: CalendarOwner) {
  return and(
    eq(state.workspaceId, owner.workspaceId),
    eq(state.userId, owner.userId),
  )
}

function cursorFilter(owner: CalendarOwner, expected: CalendarCursor) {
  return and(
    ownerFilter(owner),
    eq(state.runId, expected.runId),
    sql`${state.calendarKey} is not distinct from ${expected.calendarKey}`,
    sql`${state.syncToken} is not distinct from ${expected.syncToken}`,
    eq(state.windowStart, expected.windowStart),
  )
}

/**
 * Returns the Workflow that last claimed this member's sync, whatever the
 * status. A run marks the row idle before its notes steps, so only the
 * Workflow's own status says whether it has finished.
 */
export async function lastCalendarRun(db: Db, owner: CalendarOwner) {
  const [row] = await db
    .select({ runId: state.runId })
    .from(state)
    .where(ownerFilter(owner))
  return row?.runId ?? null
}

/**
 * Claims the member's calendar cursor for this Workflow without resetting the window.
 * Returns null when a run other than `endedRunId` holds an unfinished claim.
 */
export async function beginCalendarSync(
  db: Db,
  owner: CalendarOwner,
  runId: string,
  now: Date,
  endedRunId: string | null = null,
) {
  const [row] = await db
    .insert(state)
    .values({
      ...owner,
      runId,
      windowStart: calendarWindowStart(now),
      status: 'syncing',
    })
    .onConflictDoUpdate({
      target: [state.workspaceId, state.userId],
      set: { runId, status: 'syncing', lastError: null },
      setWhere: or(
        ne(state.status, 'syncing'),
        eq(state.runId, runId),
        sql`${state.runId} is not distinct from ${endedRunId}`,
      ),
    })
    .returning()
  if (row === undefined) return null
  const { calendarKey, syncToken, windowStart, lastSyncedAt } =
    calendarSyncStateSelectSchema.parse(row)
  return { runId, calendarKey, syncToken, windowStart, lastSyncedAt }
}

/**
 * Keeps a cursor for the same calendar. A different source, or a calendar that
 * stopped syncing long enough to lose access, starts a full window. Google's
 * sync token would skip the unchanged events that need to restore that access.
 */
export async function bindCalendarSource(
  db: Db,
  owner: CalendarOwner,
  cursor: CalendarCursor & Pick<CalendarState, 'lastSyncedAt'>,
  calendarKey: string,
  now: Date,
): Promise<CalendarSourceCursor | null> {
  const { runId, syncToken, windowStart, lastSyncedAt } = cursor
  if (
    cursor.calendarKey === calendarKey &&
    (lastSyncedAt === null || lastSyncedAt > staleBefore(now))
  )
    return { runId, calendarKey, syncToken, windowStart }
  const updated = {
    calendarKey,
    syncToken: null,
    windowStart: calendarWindowStart(now),
    lastSyncedAt: null,
  }
  if (await compareAndSetCalendarSync(db, owner, cursor, updated)) {
    return {
      runId: cursor.runId,
      calendarKey,
      syncToken: null,
      windowStart: updated.windowStart,
    }
  }

  // The binding can commit before the Workflow records the step result.
  const [bound] = await db
    .select({ syncToken: state.syncToken, windowStart: state.windowStart })
    .from(state)
    .where(
      and(
        ownerFilter(owner),
        eq(state.runId, cursor.runId),
        eq(state.calendarKey, calendarKey),
      ),
    )
  return bound ? { runId: cursor.runId, calendarKey, ...bound } : null
}

/** Checks whether this run's cursor still owns the page it is processing. */
export async function calendarCursorMatches(
  db: Db,
  owner: CalendarOwner,
  expected: CalendarCursor,
) {
  const rows = await calendarCursorQuery(db, owner, expected)
  return rows.length === 1
}

function calendarCursorQuery(
  db: Pick<Db, 'select'>,
  owner: CalendarOwner,
  expected: CalendarCursor,
) {
  return db
    .select({ workspaceId: state.workspaceId })
    .from(state)
    .where(cursorFilter(owner, expected))
}

/** Fences Meeting writes against cursor updates until the write transaction ends. */
export async function lockCalendarCursor(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
  owner: CalendarOwner,
  expected: CalendarCursor,
) {
  const rows = await calendarCursorQuery(tx, owner, expected).for('update')
  return rows.length === 1
}

/** Updates the cursor and status only while this run still owns the expected cursor. */
export async function compareAndSetCalendarSync(
  db: Db,
  owner: CalendarOwner,
  expected: CalendarCursor,
  change: CalendarChange,
) {
  const rows = await db
    .update(state)
    .set(change)
    .where(cursorFilter(owner, expected))
    .returning({ workspaceId: state.workspaceId })
  return rows.length === 1
}
