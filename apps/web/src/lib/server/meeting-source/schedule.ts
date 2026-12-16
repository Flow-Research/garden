import { Result, TaggedError } from 'better-result'
import { and, eq, exists, gt, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { createRuntimeDbClient, schema, type Db } from '@garden/db/runtime'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { AppEnv } from '@/lib/server/env'
import { connectedCalendar, expireMeetingAccess } from './expire-access'

export const CALENDAR_SYNC_CRON = '*/5 * * * *'

export type CalendarSyncParams = {
  workspaceId: string
  userId: string
}

/**
 * Which notes rows a sync checks for new text. Every row costs a Calendar and a
 * Drive read even when unchanged, and notes are rarely edited once written.
 * - `fresh`: rows whose Meeting started in the last day and that have no saved
 *   text or started in the last four hours, while Gemini may still be writing.
 * - `week`: rows whose Meeting started in the last seven days.
 * - `all`: every row in the Calendar sync window.
 */
export type NotesScope = 'fresh' | 'week' | 'all'

/** Scheduled deliveries resolve the due scope only after claiming notes. */
export type CalendarSyncPayload = CalendarSyncParams & {
  scheduledTime?: number
  notes?: NotesScope
}

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'calendar-sync-schedule',
})

export class CalendarSyncStartError extends TaggedError(
  'CalendarSyncStartError',
)<{ message: string; cause: unknown }>() {}

function isDuplicateInstance({ cause }: CalendarSyncStartError) {
  const message = (
    cause instanceof Error ? cause.message : String(cause)
  ).toLowerCase()
  return (
    message.includes('instance.already_exists') ||
    message.includes('already exists')
  )
}

/**
 * Whether a delivery is the hourly one. It reads the scheduled time, not the
 * clock, so a late top-of-hour delivery still counts.
 */
function isHourlyDelivery(scheduledTime: number) {
  return new Date(scheduledTime).getUTCMinutes() === 0
}

/**
 * Each member's hourly check runs at a five-minute slot, and their daily check
 * at an hour, both derived from their ID. Only wider scans are staggered.
 * The slot uses different bits of the hash from the hour, so
 * members who share a daily hour do not also share a slot.
 */
function notesSchedule(userId: string) {
  let hash = 0
  for (const char of userId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return { hour: hash % 24, minute: (Math.floor(hash / 24) % 12) * 5 }
}

/** Compare with the most recent slot so missing a delivery never loses a scan. */
export function notesScopeFor(
  scheduledTime: number,
  userId: string,
  progress: {
    weekNotesThrough: Date
    fullNotesThrough: Date
    reconnected: boolean
  },
): NotesScope {
  const { hour, minute } = notesSchedule(userId)
  const hourMs = 60 * 60 * 1000
  const latestSlot = (period: number, offset: number) =>
    Math.floor((scheduledTime - offset) / period) * period + offset
  const slot = minute * 60_000
  if (
    progress.reconnected ||
    progress.fullNotesThrough.getTime() <
      latestSlot(24 * hourMs, hour * hourMs + slot)
  )
    return 'all'
  return progress.weekNotesThrough.getTime() < latestSlot(hourMs, slot)
    ? 'week'
    : 'fresh'
}

/** Whether a Calendar sync Workflow instance has not finished yet. */
export async function isWorkflowRunning(
  env: Pick<AppEnv, 'CALENDAR_SYNC_WORKFLOW'>,
  instanceId: string,
) {
  const status = await Result.tryPromise({
    try: async () => {
      const instance = await env.CALENDAR_SYNC_WORKFLOW?.get(instanceId)
      return (await instance?.status())?.status
    },
    catch: (cause) => cause,
  })
  return status.match({
    ok: (value) =>
      value === 'queued' ||
      value === 'running' ||
      value === 'paused' ||
      value === 'waiting' ||
      value === 'waitingForPause',
    err: (cause) => {
      if (
        cause instanceof Error &&
        cause.message.includes('instance.not_found')
      )
        return false
      throw cause
    },
  })
}

/** Claim notes separately so retries cannot block a newer event sync. */
export async function beginNotesRefresh(
  db: Db,
  env: Pick<AppEnv, 'CALENDAR_SYNC_WORKFLOW'>,
  delivery: CalendarSyncPayload,
  runId: string,
) {
  const { account, calendarSyncState: state } = schema
  const current = and(
    eq(state.workspaceId, delivery.workspaceId),
    eq(state.userId, delivery.userId),
    eq(state.runId, runId),
    eq(state.status, 'idle'),
  )
  // OAuth updates the mirror before starting a Workflow. A skipped or failed
  // start therefore leaves the full scan due until a later delivery covers it.
  const [progress] = await db
    .select({
      notesRunId: state.notesRunId,
      weekNotesThrough: state.weekNotesThrough,
      fullNotesThrough: state.fullNotesThrough,
      reconnected: exists(
        db
          .select({ id: account.id })
          .from(account)
          .where(
            and(
              connectedCalendar,
              eq(account.workspaceId, state.workspaceId),
              eq(account.userId, state.userId),
              gt(account.updatedAt, state.fullNotesThrough),
            ),
          ),
      ).mapWith(Boolean),
    })
    .from(state)
    .where(current)
  if (!progress) return null
  const previous = progress.notesRunId
  if (
    previous !== null &&
    previous !== runId &&
    (await isWorkflowRunning(env, previous))
  )
    return null
  const [claimed] = await db
    .update(state)
    .set({ notesRunId: runId })
    .where(
      and(current, sql`${state.notesRunId} is not distinct from ${previous}`),
    )
    .returning({ notesRunId: state.notesRunId })
  if (!claimed) return null
  return delivery.scheduledTime === undefined
    ? (delivery.notes ?? 'all')
    : notesScopeFor(delivery.scheduledTime, delivery.userId, progress)
}

/** Release only this notes claim. Late deliveries cannot move progress backwards. */
export async function finishNotesRefresh(
  db: Db,
  owner: CalendarSyncParams,
  runId: string,
  scope: NotesScope | 'incomplete',
  through: Date,
) {
  const state = schema.calendarSyncState
  await db
    .update(state)
    .set({
      notesRunId: null,
      weekNotesThrough:
        scope === 'fresh' || scope === 'incomplete'
          ? undefined
          : sql`greatest(${state.weekNotesThrough}, ${through.toISOString()}::timestamptz)`,
      fullNotesThrough:
        scope !== 'all'
          ? undefined
          : sql`greatest(${state.fullNotesThrough}, ${through.toISOString()}::timestamptz)`,
    })
    .where(
      and(
        eq(state.workspaceId, owner.workspaceId),
        eq(state.userId, owner.userId),
        eq(state.notesRunId, runId),
      ),
    )
}

type CalendarSyncTrigger =
  | { kind: 'connect'; mirroredAt: number }
  | { kind: 'cron'; scheduledTime: number }

/** Starts one Workflow for a connect or cron delivery, including duplicate deliveries. */
export async function startCalendarSync(
  env: Pick<AppEnv, 'CALENDAR_SYNC_WORKFLOW'>,
  params: CalendarSyncParams,
  trigger: CalendarSyncTrigger,
): Promise<Result<void, CalendarSyncStartError>> {
  const workflow = env.CALENDAR_SYNC_WORKFLOW
  if (workflow === undefined) return Result.ok()
  const { workspaceId, userId } = params
  const delivery =
    trigger.kind === 'connect'
      ? `connect:${trigger.mirroredAt}`
      : trigger.scheduledTime
  const key = `calendar-sync:${workspaceId}:${userId}:${delivery}`
  const payload: CalendarSyncPayload = {
    workspaceId,
    userId,
    ...(trigger.kind === 'connect'
      ? { notes: 'all' }
      : { scheduledTime: trigger.scheduledTime }),
  }
  const started = await Result.tryPromise({
    try: async () => {
      // Cloudflare permits at most 100 characters and excludes colons.
      const hash = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(key),
      )
      const id = `calendar-sync-${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
      await workflow.create({ id, params: payload })
    },
    catch: (cause) =>
      new CalendarSyncStartError({
        message: 'Could not start Calendar sync.',
        cause,
      }),
  })
  return started
    .tryRecover((error) =>
      isDuplicateInstance(error) ? Result.ok() : Result.err(error),
    )
    .tapError((error) =>
      logger.error('calendar_sync.start_failed', {
        workspaceId,
        userId,
        trigger: trigger.kind,
        ...errorFields(error),
      }),
    )
}

/** Current workspace members with a connected Calendar, and their sync state. */
function connectedOwners(db: Db) {
  const { account, member, calendarSyncState: state } = schema
  return db
    .selectDistinct({
      workspaceId: member.organizationId,
      userId: member.userId,
      status: state.status,
      runId: state.runId,
    })
    .from(account)
    .innerJoin(
      member,
      and(
        eq(account.workspaceId, member.organizationId),
        eq(account.userId, member.userId),
      ),
    )
    .leftJoin(
      state,
      and(
        eq(state.workspaceId, member.organizationId),
        eq(state.userId, member.userId),
      ),
    )
    .where(connectedCalendar)
}

/**
 * Starts a sync for each connected member whose last sync is not still
 * running. Members whose last sync failed or needs reconnecting retry only on
 * the hour; reconnecting starts its own sync.
 */
async function startScheduledSyncs(
  env: Pick<AppEnv, 'CALENDAR_SYNC_WORKFLOW'>,
  owners: Awaited<ReturnType<typeof connectedOwners>>,
  scheduledTime: number,
) {
  const hourly = isHourlyDelivery(scheduledTime)
  for (const { workspaceId, userId, status, runId } of owners) {
    if (!hourly && (status === 'failed' || status === 'needs_reconnect'))
      continue
    if (
      status === 'syncing' &&
      runId !== null &&
      (await Result.tryPromise(() => isWorkflowRunning(env, runId))).unwrapOr(
        false,
      )
    )
      continue
    // The next run retries a member whose sync could not start.
    await startCalendarSync(
      env,
      { workspaceId, userId },
      { kind: 'cron', scheduledTime },
    )
  }
}

/**
 * Starts Calendar syncs on every delivery and checks for expired Meeting
 * access on the hourly one.
 */
export async function scheduleCalendarSyncs(
  env: Pick<
    AppEnv,
    | 'HYPERDRIVE'
    | 'CALENDAR_SYNC_WORKFLOW'
    | 'HELIX_URL'
    | 'HELIX_API_KEY'
    | 'AI'
    | 'BRAIN_FILES'
  >,
  scheduledTime: number,
) {
  const client = await createRuntimeDbClient(env.HYPERDRIVE)
  const owners = await Result.tryPromise(() => connectedOwners(client.db))
  // Expiry runs alongside the Workflow calls, so a slow one cannot hold it
  // until the next scan an hour away. Expiry alone uses the connection then.
  const [started, expired] = await Promise.all([
    owners.andThenAsync((list) =>
      Result.tryPromise(() => startScheduledSyncs(env, list, scheduledTime)),
    ),
    Result.tryPromise(async () => {
      if (!isHourlyDelivery(scheduledTime) || env.HELIX_URL === undefined)
        return
      const brainLive = makeWebBrainLive({
        baseUrl: env.HELIX_URL,
        apiKey: env.HELIX_API_KEY,
        ai: env.AI,
        files: env.BRAIN_FILES,
      })
      await Effect.runPromise(
        expireMeetingAccess(client.db).pipe(Effect.provide(brainLive)),
      )
    }),
  ])
  await Result.tryPromise(() => client.close())
  const [, errors] = Result.partition([started, expired])
  const [first, second] = errors
  if (second !== undefined)
    throw new AggregateError(
      [first?.cause, second.cause],
      'Calendar syncs and access expiry failed.',
    )
  if (first !== undefined) throw first.cause
}
