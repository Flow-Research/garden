import { createGardenLogger } from '@garden/observability/logger'
import { Agent, getAgentByName } from 'agents'
import { Result, TaggedError } from 'better-result'
import type { AppEnv } from '@/lib/server/env'
import { deploymentTargets } from '../../../../../../deploy-targets.mjs'
import { BRAIN_SYNC_DEFAULTS } from './drain'
import { logBrainSyncDrainFailure, runBrainSyncDrain } from './run'

const logger = createGardenLogger({
  service: 'garden-web',
  component: 'brain-sync',
})

/** The one ticker instance per deploy target. */
export const BRAIN_SYNC_TICKER_NAME = 'brain-sync'

/**
 * Drains the Brain sync outbox a few seconds after each change, so the Brain
 * catches up faster than the one-minute cron allows. Runs `tick` on an Agents
 * SDK interval schedule: the SDK sets the next run `tickSeconds` after a tick
 * finishes, also when it fails, so ticks never overlap and a failure never
 * stops the ticker. The cron calls `ensureScheduled` as the backstop.
 */
export class BrainSyncTicker extends Agent<Cloudflare.Env> {
  // The SDK restarts an interval job it thinks is hung. A tick stops claiming
  // after its drain budget, but its last batch may run until its lease ends.
  static override options = {
    hungScheduleTimeoutSeconds: BRAIN_SYNC_DEFAULTS.leaseSeconds,
  }

  /**
   * Starts ticking every `tickSeconds` unless that schedule already exists,
   * and cancels ticks at any other interval. Returns whether it armed.
   */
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

  /** Drains until nothing is due or the drain budget runs out. */
  async tick(): Promise<void> {
    const result = await runBrainSyncDrain(this.env)
    if (result.isErr()) logBrainSyncDrainFailure(result.error)
  }
}

/** Arming the ticker failed: its Durable Object or the SDK schedule threw. */
export class BrainSyncTickerError extends TaggedError('BrainSyncTickerError')<{
  readonly message: string
  readonly cause: unknown
}>() {}

/** Logs a failure to arm the ticker. */
export function logBrainSyncTickerFailure(error: BrainSyncTickerError) {
  logger.error('brain_sync.ticker_arm_failed', {
    error_type: error._tag,
    code: 'ticker_arm_failed',
    message:
      error.cause instanceof Error ? error.cause.message : String(error.cause),
  })
}

/**
 * Makes sure this target's ticker is scheduled. The Brain sync cron calls it
 * every minute, so a deploy or a lost schedule costs at most a minute of
 * latency. Does nothing on targets without `brainSyncTickSeconds`.
 */
export async function ensureBrainSyncTicker(
  env: Pick<AppEnv, 'BRAIN_SYNC_TICKER' | 'DEPLOY_TARGET'>,
): Promise<Result<void, BrainSyncTickerError>> {
  const tickSeconds =
    env.DEPLOY_TARGET === undefined
      ? null
      : deploymentTargets[env.DEPLOY_TARGET].brainSyncTickSeconds
  if (tickSeconds === null) return Result.ok()
  return (
    await Result.tryPromise({
      try: async () => {
        const ticker = await getAgentByName(
          env.BRAIN_SYNC_TICKER,
          BRAIN_SYNC_TICKER_NAME,
        )
        return await ticker.ensureScheduled(tickSeconds)
      },
      catch: (cause) =>
        new BrainSyncTickerError({
          message: 'Failed to arm the Brain sync ticker.',
          cause,
        }),
    })
  )
    .tap(({ armed }) => {
      if (armed)
        logger.info('brain_sync.ticker_armed', { tick_seconds: tickSeconds })
    })
    .map(() => undefined)
}
