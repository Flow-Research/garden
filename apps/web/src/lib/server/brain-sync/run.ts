import { makeWebBrainLive } from '@garden/brain/services/web'
import { Brain } from '@garden/brain/services/brain'
import { createRuntimeDbPool } from '@garden/db/runtime'
import { createGardenLogger } from '@garden/observability/logger'
import { Result, TaggedError } from 'better-result'
import { Cause, Effect, Exit } from 'effect'
import type { AppEnv } from '@/lib/server/env'
import {
  BRAIN_SYNC_DEFAULTS,
  describeBrainSyncError,
  drainBrainSync,
  type BrainSyncDrainSummary,
} from './drain'

/** A drain run that could not start or could not reach its database. */
export class BrainSyncDrainError extends TaggedError('BrainSyncDrainError')<{
  readonly errorType: string
  readonly code: string
  readonly message: string
  readonly status?: number
}>() {}

const logger = createGardenLogger({
  service: 'garden-web',
  component: 'brain-sync',
})

/** Logs a drain-level failure with the fields produced by the shared error description. */
export function logBrainSyncDrainFailure(error: BrainSyncDrainError) {
  logger.error('brain_sync.drain_failed', {
    error_type: error.errorType,
    code: error.code,
    ...(error.status === undefined ? {} : { status: error.status }),
    message: error.message,
  })
}

type BrainSyncEnv = Pick<
  AppEnv,
  'HYPERDRIVE' | 'HELIX_URL' | 'HELIX_API_KEY' | 'AI' | 'BRAIN_FILES'
>

/**
 * Runs one Brain sync drain against the Worker's database and Brain.
 * `workspaceId` limits it to one workspace and `budgetMs` overrides the
 * drain's time budget (the eval drain route passes `0` for one batch).
 */
export async function runBrainSyncDrain(
  env: BrainSyncEnv,
  input: { readonly workspaceId?: string; readonly budgetMs?: number } = {},
): Promise<Result<BrainSyncDrainSummary, BrainSyncDrainError>> {
  const baseUrl = env.HELIX_URL
  if (baseUrl === undefined) {
    return Result.err(
      new BrainSyncDrainError({
        errorType: 'BrainSyncDrainError',
        code: 'helix_url_missing',
        message: 'Brain sync needs HELIX_URL.',
      }),
    )
  }
  // A task writer can hold its own connection and a second Person connection.
  const maxConnections = BRAIN_SYNC_DEFAULTS.writerConcurrency * 2
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const { db } = yield* Effect.acquireRelease(
          Effect.sync(() =>
            createRuntimeDbPool(
              env.HYPERDRIVE.connectionString,
              maxConnections,
            ),
          ),
          ({ close }) => Effect.promise(() => close()),
        )
        const brain = yield* Brain
        return yield* drainBrainSync({
          db,
          brain,
          ...(input.workspaceId === undefined
            ? {}
            : { workspaceId: input.workspaceId }),
          ...(input.budgetMs === undefined
            ? {}
            : { options: { budgetMs: input.budgetMs } }),
        })
      }).pipe(
        Effect.provide(
          makeWebBrainLive({
            baseUrl,
            apiKey: env.HELIX_API_KEY,
            ai: env.AI,
            files: env.BRAIN_FILES,
          }),
        ),
      ),
    ),
  )
  if (Exit.isSuccess(exit)) return Result.ok(exit.value)
  const error = describeBrainSyncError(Cause.squash(exit.cause))
  return Result.err(
    new BrainSyncDrainError({
      errorType: error.error_type,
      code: error.code,
      message: error.message,
      ...(error.status === undefined ? {} : { status: error.status }),
    }),
  )
}
