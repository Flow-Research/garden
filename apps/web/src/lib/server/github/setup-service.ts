import { Effect, Result as EffectResult } from 'effect'
import { Result, type Result as ResultValue } from 'better-result'
import type { Db } from '@/lib/server/db'
import type { AppEnv } from '@/lib/server/env'
import {
  syncCapabilities,
  type CapabilitySyncError,
} from '@/lib/server/capability-sync'
import { captureApiFailure } from '@/lib/server/api-logging'
import {
  ConnectorCallbackDatabaseError,
  recordConnectorCallbackEvent,
  type ConnectorCallbackEventView,
  type ConnectorCallbackStatus,
} from '@/lib/server/connector-callback-events'
import { completeGitHubAppInstallation } from '@/lib/server/github-app'
import { setGitHubInstallationStatusByWorkspace } from '@/lib/server/queries/github'

type GitHubSetupEnv = Pick<
  AppEnv,
  | 'BETTER_AUTH_SECRET'
  | 'GITHUB_CLIENT_ID'
  | 'GITHUB_APP_ID'
  | 'GITHUB_APP_PRIVATE_KEY'
>

export type GitHubSetupOutcome = {
  status: ConnectorCallbackStatus
  stage: string
  message: string
  errorCode?: string | null
  accountLogin?: string | null
}

function gitHubInstallErrorToOutcome(error: {
  code: string
  message: string
}): GitHubSetupOutcome {
  return {
    status: 'error',
    stage: error.code,
    message: error.message,
    errorCode: error.code,
  }
}

function syncResultToGitHubOutcome(args: {
  accountLogin: string
  syncError?: CapabilitySyncError
}): GitHubSetupOutcome {
  if (args.syncError === undefined) {
    return {
      status: 'success',
      stage: 'connected',
      message: 'GitHub connected.',
      accountLogin: args.accountLogin,
    }
  }

  return {
    status: 'degraded',
    stage: args.syncError.code,
    message: 'GitHub connected. Tool sync needs attention.',
    errorCode: args.syncError.code,
    accountLogin: args.accountLogin,
  }
}

async function markGitHubInstallDegraded(args: {
  db: Db
  workspaceId: string
}) {
  return Result.tryPromise({
    try: async () => {
      await setGitHubInstallationStatusByWorkspace(args.db, {
        workspaceId: args.workspaceId,
        status: 'degraded',
      })
    },
    catch: (cause) =>
      new ConnectorCallbackDatabaseError({
        operation: 'update',
        cause,
        message:
          cause instanceof Error
            ? cause.message
            : 'Failed to mark GitHub installation as degraded',
      }),
  })
}

/**
 * Completes the GitHub App callback. Provider install failures and capability
 * sync failures are `Ok(error/degraded)` product outcomes for the callback
 * ledger; only critical persistence failures stay `Err`.
 */
export async function finishGitHubSetupCallback(args: {
  db: Db
  env: GitHubSetupEnv
  userId: string
  workspaceId: string
  flowId?: string | null
  installationId: string
}): Promise<
  ResultValue<
    { outcome: GitHubSetupOutcome; event: ConnectorCallbackEventView },
    ConnectorCallbackDatabaseError
  >
> {
  return Result.gen(async function* () {
    const installResult = await completeGitHubAppInstallation({
      db: args.db,
      env: args.env,
      userId: args.userId,
      workspaceId: args.workspaceId,
      installationId: args.installationId,
    })

    const outcome = yield* Result.await(
      Result.match(installResult, {
        ok: async ({ accountLogin }) => {
          const syncResult = await Effect.runPromise(
            Effect.result(
              syncCapabilities('github', args.userId, args.workspaceId),
            ),
          )
          if (EffectResult.isFailure(syncResult)) {
            await captureApiFailure({
              event: 'github.installation.capability_sync_failed',
              error: syncResult.failure,
              level: 'warn',
            })
          }
          const nextOutcome = syncResultToGitHubOutcome({
            accountLogin,
            syncError: EffectResult.isFailure(syncResult)
              ? syncResult.failure
              : undefined,
          })

          return nextOutcome.status === 'degraded'
            ? (
                await markGitHubInstallDegraded({
                  db: args.db,
                  workspaceId: args.workspaceId,
                })
              ).map(() => nextOutcome)
            : Result.ok(nextOutcome)
        },
        err: async (error) => {
          await captureApiFailure({
            event: 'github.installation.callback_failed',
            error,
          })
          return Result.ok(gitHubInstallErrorToOutcome(error))
        },
      }),
    )

    const event = yield* Result.await(
      recordConnectorCallbackEvent({
        db: args.db,
        userId: args.userId,
        workspaceId: args.workspaceId,
        connectorId: 'github',
        flowId: args.flowId,
        source: 'github_app',
        status: outcome.status,
        stage: outcome.stage,
        message: outcome.message,
        errorCode: outcome.errorCode,
        accountLogin: outcome.accountLogin,
      }),
    )

    return Result.ok({ outcome, event })
  })
}
