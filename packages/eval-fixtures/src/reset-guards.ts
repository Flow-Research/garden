import { Result } from 'better-result'
import { helixUrlRefusal } from '../../../deploy-targets.mjs'
import { checkEvalDatabaseUrl, EvalTargetRefused } from './database-identity.ts'
import { describeResetError } from './reset-error.ts'
import { evalDatabaseIdentity, evalTarget } from './eval-target.ts'

export const EVAL_HELIX_MARKER = {
  label: 'eval_target',
  target: 'eval',
  markerId: 'garden-eval-helix-v1',
} as const

type ResetReaders = {
  checkWorkspaces: (
    databaseUrl: string,
  ) => Promise<Result<void, EvalTargetRefused>>
  readHelixMarkers: (helixUrl: string) => Promise<readonly unknown[]>
}

/** Proves the reset target's identity using read-only checks before any wipe. */
export function checkResetTarget(
  env: Readonly<Record<string, string | undefined>>,
  readers: ResetReaders,
) {
  return Result.gen(async function* () {
    if (env.GARDEN_DEPLOY_TARGET !== 'eval') {
      return refuse('deploy_target', 'GARDEN_DEPLOY_TARGET must be eval.')
    }

    const databaseUrl = yield* checkEvalDatabaseUrl({
      url: env.EVAL_DATABASE_URL,
      identity: evalDatabaseIdentity(),
      env,
    })

    const helixUrl = env.EVAL_HELIX_URL
    if (!helixUrl) return refuse('helix_url', 'EVAL_HELIX_URL is not set.')
    const helixRefusal = helixUrlRefusal(helixUrl, evalTarget.helixHostSha256)
    if (helixRefusal) {
      return refuse('helix_url', 'EVAL_HELIX_URL ' + helixRefusal + '.')
    }

    const buckets = [
      evalTarget.filesBucket,
      evalTarget.brainFilesBucket,
      evalTarget.executorBlobsBucket,
    ] as const

    yield* Result.await(
      Result.tryPromise(
        {
          try: () => readers.checkWorkspaces(databaseUrl),
          catch: describeResetError,
        },
        {
          retry: {
            times: 2,
            delayMs: 500,
            backoff: 'constant',
            shouldRetry: (error) => error.retryable,
          },
        },
      ).then((result) =>
        result
          .mapError(
            ({ reason }) =>
              new EvalTargetRefused({
                check: 'database_reachable',
                message: 'Could not read the eval database: ' + reason + '.',
              }),
          )
          .andThen((verdict) => verdict),
      ),
    )

    const markers = yield* Result.await(
      Result.tryPromise(
        {
          try: () => readers.readHelixMarkers(helixUrl),
          catch: describeResetError,
        },
        {
          retry: {
            times: 2,
            delayMs: 500,
            backoff: 'constant',
            shouldRetry: (error) => error.retryable,
          },
        },
      ).then((result) =>
        result.mapError(
          ({ reason }) =>
            new EvalTargetRefused({
              check: 'helix_reachable',
              message: 'Could not read the eval Helix marker: ' + reason + '.',
            }),
        ),
      ),
    )
    yield* checkHelixMarker(markers)

    return Result.ok({ databaseUrl, helixUrl, buckets })
  })
}

/** Requires exactly one eval marker with the expected properties. */
export function checkHelixMarker(markers: readonly unknown[]) {
  const [marker] = markers
  if (
    markers.length !== 1 ||
    typeof marker !== 'object' ||
    marker === null ||
    !('target' in marker) ||
    marker.target !== EVAL_HELIX_MARKER.target ||
    !('marker_id' in marker) ||
    marker.marker_id !== EVAL_HELIX_MARKER.markerId
  ) {
    return refuse(
      'helix_marker',
      'Helix must contain exactly one valid eval marker.',
    )
  }
  return Result.ok(undefined)
}

function refuse(check: string, message: string) {
  return Result.err(new EvalTargetRefused({ check, message }))
}
