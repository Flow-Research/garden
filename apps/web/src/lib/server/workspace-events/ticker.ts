import { createGardenLogger } from '@garden/observability/logger'
import { Agent, getAgentByName } from 'agents'
import { Result, TaggedError } from 'better-result'
import type { AppEnv } from '@/lib/server/env'
import { deploymentTargets } from '../../../../../../deploy-targets.mjs'
import { WORKSPACE_EVENT_DEFAULTS } from './drain'
import { logWorkspaceEventDrainFailure, runWorkspaceEventDrain } from './run'

const logger = createGardenLogger({
  service: 'garden-web',
  component: 'workspace-events',
})

/** The one ticker instance per deploy target. */
export const WORKSPACE_EVENT_TICKER_NAME = 'workspace-events'

/**
 * Drains workspace event deliveries a few seconds after each event. Mirrors
 * BrainSyncTicker: one non-overlapping interval schedule, with the every-minute
 * cron re-arming it as a backstop.
 */
export class WorkspaceEventTicker extends Agent<Cloudflare.Env> {
  static override options = {
    hungScheduleTimeoutSeconds: WORKSPACE_EVENT_DEFAULTS.leaseSeconds,
  }

  async ensureScheduled(tickSeconds: number): Promise<{ armed: boolean }> {
    const ticks = (await this.listSchedules({ type: 'interval' })).filter(
      (schedule) => schedule.callback === 'tick',
    )
    let current = false
    for (const schedule of ticks) {
      if (
        schedule.type === 'interval' &&
        schedule.intervalSeconds === tickSeconds
      ) {
        current = true
      } else {
        await this.cancelSchedule(schedule.id)
      }
    }
    if (current) return { armed: false }
    await this.scheduleEvery(tickSeconds, 'tick')
    return { armed: true }
  }

  async tick(): Promise<void> {
    const result = await runWorkspaceEventDrain(this.env)
    if (result.isErr()) logWorkspaceEventDrainFailure(result.error)
  }
}

export class WorkspaceEventTickerError extends TaggedError(
  'WorkspaceEventTickerError',
)<{
  readonly message: string
  readonly cause: unknown
}>() {}

export function logWorkspaceEventTickerFailure(
  error: WorkspaceEventTickerError,
) {
  logger.error('workspace_event.ticker_arm_failed', {
    error_type: error._tag,
    code: 'ticker_arm_failed',
    message:
      error.cause instanceof Error ? error.cause.message : String(error.cause),
  })
}

/**
 * Arms this target's ticker. Shares the Brain sync cadence: 2 seconds on
 * staging and dev, none on preview and eval.
 */
export async function ensureWorkspaceEventTicker(
  env: Pick<AppEnv, 'WORKSPACE_EVENT_TICKER' | 'DEPLOY_TARGET'>,
): Promise<Result<void, WorkspaceEventTickerError>> {
  const tickSeconds =
    env.DEPLOY_TARGET === undefined
      ? null
      : deploymentTargets[env.DEPLOY_TARGET].brainSyncTickSeconds
  if (tickSeconds === null) return Result.ok()
  return (
    await Result.tryPromise({
      try: async () => {
        const ticker = await getAgentByName(
          env.WORKSPACE_EVENT_TICKER,
          WORKSPACE_EVENT_TICKER_NAME,
        )
        return await ticker.ensureScheduled(tickSeconds)
      },
      catch: (cause) =>
        new WorkspaceEventTickerError({
          message: 'Failed to arm the workspace event ticker.',
          cause,
        }),
    })
  )
    .tap(({ armed }) => {
      if (armed)
        logger.info('workspace_event.ticker_armed', {
          tick_seconds: tickSeconds,
        })
    })
    .map(() => undefined)
}
