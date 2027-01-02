import { makeWebBrainLive } from '@garden/brain/services/web'
import { Brain } from '@garden/brain/services/brain'
import { createRuntimeDbPool } from '@garden/db/runtime'
import { Result, TaggedError } from 'better-result'
import { Cause, Effect, Exit } from 'effect'
import type { AppEnv } from '@/lib/server/env'
import { drainBrainPublishJobs } from './drain'

export class BrainPublishDrainError extends TaggedError(
  'BrainPublishDrainError',
)<{
  readonly message: string
  readonly cause?: unknown
}>() {}

type PublishEnv = Pick<
  AppEnv,
  'HYPERDRIVE' | 'HELIX_URL' | 'HELIX_API_KEY' | 'AI' | 'BRAIN_FILES'
>

/** Runs a scheduled batch, or only the eval workspace requested by its manager. */
export const runBrainPublishDrain = async (
  env: PublishEnv,
  workspaceId?: string,
): Promise<
  Result<{ claimed: number; published: number }, BrainPublishDrainError>
> => {
  if (env.HELIX_URL === undefined) {
    return Result.err(
      new BrainPublishDrainError({
        message: 'Brain publishing needs HELIX_URL.',
      }),
    )
  }
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const { db } = yield* Effect.acquireRelease(
          Effect.sync(() =>
            createRuntimeDbPool(env.HYPERDRIVE.connectionString, 4),
          ),
          ({ close }) => Effect.promise(() => close()),
        )
        const brain = yield* Brain
        return yield* Effect.tryPromise({
          try: () => drainBrainPublishJobs({ db, brain, workspaceId }),
          catch: (cause) =>
            new BrainPublishDrainError({
              message: 'Brain publish drain failed.',
              cause,
            }),
        })
      }).pipe(
        Effect.provide(
          makeWebBrainLive({
            baseUrl: env.HELIX_URL,
            apiKey: env.HELIX_API_KEY,
            ai: env.AI,
            files: env.BRAIN_FILES,
          }),
        ),
      ),
    ),
  )
  if (Exit.isSuccess(exit)) return Result.ok(exit.value)
  return Result.err(
    new BrainPublishDrainError({
      message: 'Brain publish drain failed.',
      cause: Cause.squash(exit.cause),
    }),
  )
}
