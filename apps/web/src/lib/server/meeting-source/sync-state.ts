import { and, eq, sql } from 'drizzle-orm'
import type { Db } from '@garden/db/runtime'
import { calendarSyncState as state } from '@garden/db/schema'
import { calendarSyncStateSelectSchema } from '@garden/db/validation'

type CalendarState = typeof state.$inferSelect
type CalendarOwner = Pick<CalendarState, 'workspaceId' | 'userId'>
export type CalendarCursor = Pick<
  CalendarState,
  'syncToken' | 'windowStart'
> & {
  runId: string
}
type CalendarChange = Partial<
  Pick<
    CalendarState,
    'syncToken' | 'windowStart' | 'status' | 'lastSyncedAt' | 'lastError'
  >
>

const days90 = 90 * 24 * 60 * 60 * 1000

export function calendarWindowStart(now: Date) {
  return new Date(now.getTime() - days90)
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
    sql`${state.syncToken} is not distinct from ${expected.syncToken}`,
    eq(state.windowStart, expected.windowStart),
  )
}

/** Claims the member's calendar cursor for this Workflow without resetting the window. */
export async function beginCalendarSync(
  db: Db,
  owner: CalendarOwner,
  runId: string,
  now: Date,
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
    })
    .returning()
  const { syncToken, windowStart } = calendarSyncStateSelectSchema.parse(row)
  return { runId, syncToken, windowStart }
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
