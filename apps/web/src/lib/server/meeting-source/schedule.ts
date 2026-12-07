import { Result } from 'better-result'
import { and, eq, sql } from 'drizzle-orm'
import { createRuntimeDbClient, schema } from '@garden/db/runtime'
import { createGardenLogger } from '@garden/observability/logger'
import { mirrorProviderId } from '@/lib/server/executor-engine/connection-mirror'
import type { AppEnv } from '@/lib/server/env'

export const CALENDAR_SYNC_CRON = '*/10 * * * *'

export type CalendarSyncParams = {
  workspaceId: string
  userId: string
}

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'calendar-sync-schedule',
})

type CalendarSyncTrigger =
  | { kind: 'connect'; mirroredAt: number }
  | { kind: 'cron'; scheduledTime: number }

/** Starts one Workflow for a connect or cron delivery, including duplicate deliveries. */
export async function startCalendarSync(
  env: Pick<AppEnv, 'CALENDAR_SYNC_WORKFLOW'>,
  params: CalendarSyncParams,
  trigger: CalendarSyncTrigger,
) {
  const workflow = env.CALENDAR_SYNC_WORKFLOW
  if (workflow === undefined) return
  const { workspaceId, userId } = params
  const delivery =
    trigger.kind === 'connect'
      ? `connect:${trigger.mirroredAt}`
      : trigger.scheduledTime
  const key = `calendar-sync:${workspaceId}:${userId}:${delivery}`
  const started = await Result.tryPromise(async () => {
    // Cloudflare permits at most 100 characters and excludes colons.
    const hash = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(key),
    )
    const id = `calendar-sync-${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
    return await workflow.create({ id, params })
  })
  started.tapError(({ cause }) => {
    const message = (
      cause instanceof Error ? cause.message : String(cause)
    ).toLowerCase()
    if (
      message.includes('instance.already_exists') ||
      message.includes('already exists')
    )
      return
    logger.warn('calendar_sync.start_failed', {
      workspaceId,
      userId,
      trigger: trigger.kind,
    })
  })
}

/** Starts one sync per current workspace member with a connected Calendar mirror. */
export async function scheduleCalendarSyncs(
  env: Pick<AppEnv, 'HYPERDRIVE' | 'CALENDAR_SYNC_WORKFLOW'>,
  scheduledTime: number,
) {
  const client = await createRuntimeDbClient(env.HYPERDRIVE)
  const work = await Result.tryPromise(async () => {
    const { account, member } = schema
    return await client.db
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
      .where(
        and(
          eq(account.status, 'connected'),
          sql`starts_with(${account.providerId}, ${mirrorProviderId('google_calendar', '')})`,
        ),
      )
  })
  await Result.tryPromise(() => client.close())
  if (work.isErr()) throw work.error.cause
  for (const owner of work.value) {
    await startCalendarSync(env, owner, { kind: 'cron', scheduledTime })
  }
}
