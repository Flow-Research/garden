import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { matchError } from 'better-result'
import {
  badRequest,
  json,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import {
  requireWorkspacePermission,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import { appEnv } from '@/lib/server/env'
import { captureApiFailure } from '@/lib/server/api-logging'
import { connectorCallbackSearchParams } from '@/lib/server/connector-callback-events'
import { planGitHubAppInstall } from '@/lib/server/github/install-service'

function readConnectorFlowId(request: Request) {
  const value = new URL(request.url).searchParams.get('connector_flow')?.trim()
  return value || null
}

function redirectToGitHubPanel(
  request: Request,
  workspaceId: string,
  flowId?: string | null,
) {
  const url = new URL('/connectors', request.url)
  url.search = connectorCallbackSearchParams({
    connectorId: 'github',
    flowId,
    workspaceId,
  }).toString()
  return new Response(null, {
    status: 302,
    headers: { location: url.toString() },
  })
}

/** Starts or resumes GitHub App install for the active workspace. */
export const Route = createFileRoute('/api/github/install')({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const workspaceContext = await requireWorkspaceContext(appContext, {
          missingWorkspaceResponse: () => badRequest('Workspace not found'),
        })
        if (workspaceContext instanceof Response) return workspaceContext
        const { session, workspaceId } = workspaceContext

        const permission = await requireWorkspacePermission({
          appContext,
          request,
          workspaceId,
          permissions: workspacePermissions.connectionManage,
        })
        if (permission) return permission

        const flowId = readConnectorFlowId(request)
        const result = await planGitHubAppInstall({
          db: await appContext.db(),
          env: appEnv,
          userId: session.user.id,
          workspaceId,
          flowId,
        })

        if (
          result.isErr() &&
          result.error._tag === 'GitHubInstallVerifyError'
        ) {
          await captureApiFailure({
            request,
            event: 'github.installation.verify_failed',
            error: result.error.cause ?? result.error,
            level: 'warn',
          })
        }

        return result.match({
          ok: (decision) => {
            if (decision.kind === 'already_connected') {
              return redirectToGitHubPanel(
                request,
                workspaceId,
                decision.flowId,
              )
            }
            return new Response(null, {
              status: 302,
              headers: { location: decision.location },
            })
          },
          err: (error) =>
            matchError(error, {
              GitHubInstallVerifyError: (verifyError) =>
                json({ error: verifyError.message }, verifyError.status),
              ConnectorCallbackDatabaseError: (databaseError) =>
                json({ error: databaseError.message }, 500),
            }),
        })
      },
    },
  },
})
