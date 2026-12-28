import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { matchError } from 'better-result'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import {
  badRequest,
  json,
  requireSession,
  unauthorized,
} from '@/lib/server/control-plane'
import {
  githubSetupQuerySchema,
  parseSearchParams,
} from '@/lib/server/validation/github'
import { appEnv } from '@/lib/server/env'
import {
  requireVerifiedWorkspaceActorPermission,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import { capturePostHogEvent } from '@/lib/posthog-server'
import { connectorCallbackSearchParams } from '@/lib/server/connector-callback-events'
import { resolveGitHubSetupState } from '@/lib/server/github-app'
import { finishGitHubSetupCallback } from '@/lib/server/github/setup-service'

function isDevelopmentEnv() {
  return appEnv.ENVIRONMENT === 'development'
}

function redirectToConnections(request: Request, flowId?: string | null) {
  const requestOrigin =
    URL.parse(request.url)?.origin ?? 'http://localhost:3000'
  const redirectOrigin =
    isDevelopmentEnv() && appEnv.BETTER_AUTH_URL
      ? appEnv.BETTER_AUTH_URL
      : requestOrigin
  const url = new URL('/connectors', redirectOrigin)
  url.search = connectorCallbackSearchParams({
    connectorId: 'github',
    flowId,
  }).toString()
  return new Response(null, {
    status: 302,
    headers: { location: url.toString() },
  })
}

/** Completes the GitHub App setup callback for a workspace. */
export const Route = createFileRoute('/api/github/setup')({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const query = parseSearchParams(
          request,
          githubSetupQuerySchema,
          'Invalid GitHub setup callback',
        )
        if (query.isErr()) return badRequest(query.error.message)

        if (!query.value.state) {
          return badRequest('GitHub setup callback is missing state')
        }

        const stateResult = await resolveGitHubSetupState({
          secret: appEnv.BETTER_AUTH_SECRET,
          state: query.value.state,
        })
        if (stateResult.isErr()) return badRequest(stateResult.error.message)

        const { userId, workspaceId, flowId } = stateResult.value
        if (!workspaceId) return badRequest('Workspace not found')

        // Every environment, including deployed preview and dev Workers,
        // requires the signed-in user to match the signed setup state.
        const session = await requireSession(appContext)
        if (!session) return unauthorized()
        if (session.user.id !== userId) return unauthorized()

        const denied = await requireVerifiedWorkspaceActorPermission({
          appContext,
          userId,
          workspaceId,
          permissions: workspacePermissions.connectionManage,
        })
        if (denied) return denied

        const result = await finishGitHubSetupCallback({
          db: await appContext.db(),
          env: appEnv,
          userId,
          workspaceId,
          flowId,
          installationId: query.value.installation_id,
        })

        return result.match({
          ok: ({ event, outcome }) => {
            capturePostHogEvent(appContext, {
              distinctId: userId,
              event: GARDEN_ANALYTICS_EVENTS.connectorConnectionCompleted,
              workspaceId,
              uuid: event.id,
              properties: {
                connector_id: 'github',
                callback_event_id: event.id,
                flow_id: flowId,
                source: 'github_app',
                outcome: outcome.status,
                stage: outcome.stage,
                error_code: outcome.errorCode,
                account_login: outcome.accountLogin,
              },
            })
            return redirectToConnections(request, flowId)
          },
          err: (error) =>
            matchError(error, {
              ConnectorCallbackDatabaseError: (databaseError) =>
                json({ error: databaseError.message }, 500),
            }),
        })
      },
    },
  },
})
