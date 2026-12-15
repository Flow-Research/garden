import { Result, TaggedError } from 'better-result'
import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { createRuntimeDbClient, schema } from '@garden/db/runtime'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { AppEnv } from '@/lib/server/env'
import { connectedCalendar, expireMeetingAccess } from './expire-access'

export const CALENDAR_SYNC_CRON = '*/5 * * * *'

export type CalendarSyncParams = {
  workspaceId: string
  userId: string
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
  const started = await Result.tryPromise({
    try: async () => {
      // Cloudflare permits at most 100 characters and excludes colons.
      const hash = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(key),
      )
      const id = `calendar-sync-${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
      await workflow.create({ id, params })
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

/**
 * Starts a sync for each connected workspace member and checks for expired
 * Meeting access on the hour.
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
  const work = await Result.tryPromise(async () => {
    const { account, member } = schema
    const owners = await client.db
      .selectDistinct({
        workspaceId: member.organizationId,
        userId: member.userId,
      })
      .from(account)
      .innerJoin(
        member,
        and(
          eq(account.workspaceId, member.organizationId),
          eq(account.userId, member.userId),
        ),
      )
      .where(connectedCalendar)
    // The next run retries a member whose sync could not start.
    for (const owner of owners) {
      await startCalendarSync(env, owner, { kind: 'cron', scheduledTime })
    }
    // Use the scheduled time so delayed deliveries keep the hourly expiry check.
    if (new Date(scheduledTime).getUTCMinutes() !== 0) return
    if (env.HELIX_URL === undefined) return
    const brainLive = makeWebBrainLive({
      baseUrl: env.HELIX_URL,
      apiKey: env.HELIX_API_KEY,
      ai: env.AI,
      files: env.BRAIN_FILES,
    })
    await Effect.runPromise(
      expireMeetingAccess(client.db).pipe(Effect.provide(brainLive)),
    )
  })
  await Result.tryPromise(() => client.close())
  if (work.isErr()) throw work.error.cause
}
