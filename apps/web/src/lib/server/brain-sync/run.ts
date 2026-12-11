import { makeWebBrainLive } from '@garden/brain/services/web'
import { Brain } from '@garden/brain/services/brain'
import { createRuntimeDbPool } from '@garden/db/runtime'
import { Result, TaggedError } from 'better-result'
import { Cause, Effect, Exit } from 'effect'
import type { AppEnv } from '@/lib/server/env'
import {
  describeBrainSyncError,
  drainBrainSync,
  type BrainSyncDrainSummary,
} from './drain'

/** A drain run that could not start or could not reach its database. */
export class BrainSyncDrainError extends TaggedError('BrainSyncDrainError')<{
  readonly code: string
  readonly message: string
}>() {}

type BrainSyncEnv = Pick<
  AppEnv,
  'HYPERDRIVE' | 'HELIX_URL' | 'HELIX_API_KEY' | 'AI' | 'BRAIN_FILES'
>

/**
 * Runs one Brain sync drain against the Worker's database and Brain.
 * `workspaceId` limits it to one workspace (the eval drain route).
 */
export async function runBrainSyncDrain(
  env: BrainSyncEnv,
  input: { readonly workspaceId?: string } = {},
): Promise<Result<BrainSyncDrainSummary, BrainSyncDrainError>> {
  const baseUrl = env.HELIX_URL
  if (baseUrl === undefined) {
    return Result.err(
      new BrainSyncDrainError({
        code: 'helix_url_missing',
        message: 'Brain sync needs HELIX_URL.',
      }),
    )
  }
  // The pool lets writers run at once; each writer can hold two connections
  // (its own transaction and writeBrainPerson's).
  const { db, close } = createRuntimeDbPool(env.HYPERDRIVE.connectionString)
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const brain = yield* Brain
      return yield* drainBrainSync({
        db,
        brain,
        ...(input.workspaceId === undefined
          ? {}
          : { workspaceId: input.workspaceId }),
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
  )
  await close()
  if (Exit.isSuccess(exit)) return Result.ok(exit.value)
  const error = describeBrainSyncError(Cause.squash(exit.cause))
  return Result.err(
    new BrainSyncDrainError({ code: error.code, message: error.message }),
  )
}
