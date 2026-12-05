import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import { getGitHubAppInstallation } from '@garden/connectors/github-app'
import type { Db } from '@/lib/server/db'
import type { AppEnv } from '@/lib/server/env'
import {
  recordConnectorCallbackEvent,
  type ConnectorCallbackDatabaseError,
} from '@/lib/server/connector-callback-events'
import { captureApiFailure } from '@/lib/server/api-logging'
import {
  buildGitHubAppInstallUrl,
  createGitHubSetupState,
  normalizeGitHubAppEnv,
  resolveGitHubAppSlug,
} from '@/lib/server/github-app'
import {
  getConnectedGitHubInstallation,
  setGitHubInstallationStatusById,
} from '@/lib/server/queries/github'

export class GitHubInstallVerifyError extends TaggedError(
  'GitHubInstallVerifyError',
)<{
  message: string
  status: number
  cause?: unknown
}>() {}

export type GitHubInstallDecision =
  | { kind: 'already_connected'; flowId: string | null }
  | { kind: 'redirect_to_github'; location: string }

export type GitHubInstallError =
  | GitHubInstallVerifyError
  | ConnectorCallbackDatabaseError

type GitHubInstallEnv = Pick<
  AppEnv,
  | 'BETTER_AUTH_SECRET'
  | 'GITHUB_CLIENT_ID'
  | 'GITHUB_APP_ID'
  | 'GITHUB_APP_PRIVATE_KEY'
  | 'GITHUB_APP_SLUG'
>

/**
 * Decides whether to reopen the connectors panel (already connected) or send
 * the browser to the GitHub App install URL. Marks a stale local row degraded
 * when GitHub returns 404 for the stored installation.
 */
export async function planGitHubAppInstall(input: {
  db: Db
  env: GitHubInstallEnv
  userId: string
  workspaceId: string
  flowId: string | null
  request?: Request
}): Promise<ResultValue<GitHubInstallDecision, GitHubInstallError>> {
  const connected = await getConnectedGitHubInstallation(
    input.db,
    input.workspaceId,
  )
  const verified = connected
    ? await getGitHubAppInstallation({
        env: normalizeGitHubAppEnv(input.env),
        installationId: connected.installationId,
      })
    : null

  if (connected && verified?.isOk()) {
    const event = await recordConnectorCallbackEvent({
      db: input.db,
      userId: input.userId,
      workspaceId: input.workspaceId,
      connectorId: 'github',
      flowId: input.flowId,
      source: 'github_app',
      status: 'success',
      stage: 'already_connected',
      message: 'GitHub is already connected.',
    })
    if (event.isErr()) return Result.err(event.error)
    return Result.ok({ kind: 'already_connected', flowId: input.flowId })
  }

  if (connected && verified?.isErr() && verified.error.status !== 404) {
    await captureApiFailure({
      request: input.request,
      event: 'github.installation.verify_failed',
      error: verified.error,
      level: 'warn',
    })
    return Result.err(
      new GitHubInstallVerifyError({
        message: 'Unable to verify the GitHub installation. Try again.',
        status: 502,
        cause: verified.error,
      }),
    )
  }

  if (connected && verified?.isErr() && verified.error.status === 404) {
    await setGitHubInstallationStatusById(input.db, {
      installationRowId: connected.id,
      status: 'degraded',
    })
  }

  const location = buildGitHubAppInstallUrl({
    appSlug: resolveGitHubAppSlug(input.env),
    state: await createGitHubSetupState({
      secret: input.env.BETTER_AUTH_SECRET,
      userId: input.userId,
      workspaceId: input.workspaceId,
      flowId: input.flowId,
    }),
  })
  return Result.ok({ kind: 'redirect_to_github', location })
}
