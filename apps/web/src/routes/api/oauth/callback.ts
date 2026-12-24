import { Effect, Option, Result } from 'effect'
import { createFileRoute } from '@tanstack/react-router'
import { decodeOAuthCallbackState, OAuthState } from '@executor-js/sdk/core'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  requireWorkspaceAccess,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { syncCapabilities } from '@/lib/server/capability-sync'
import { mirrorExecutorConnection } from '@/lib/server/executor-engine/connection-mirror'
import { appEnv } from '@/lib/server/env'
import { startCalendarSync } from '@/lib/server/meeting-source/schedule'
import { GOOGLE_DRIVE_CONNECTOR } from '@/lib/server/connector-sync/drive-adapter'
import { startConnectorSync } from '@/lib/server/connector-sync/schedule'
import { executorProgram } from '@/lib/server/executor-runtime'
import { createGardenLogger, errorFields } from '@garden/observability/logger'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'oauth-callback',
})

const callbackHtml = (result: {
  readonly ok: boolean
  readonly error?: string
  readonly warning?: string
}) =>
  `<!doctype html><html><body><script>
const result = ${JSON.stringify(result).replace(/</g, '\\u003c')};
if (window.opener) {
  window.opener.postMessage({ type: 'executor-oauth', ...result }, window.location.origin);
  window.close();
} else {
  window.location.replace('/home');
}
</script></body></html>`

/** Completes or cancels one OAuth callback inside Garden's request-scoped Executor. */
export const settleOAuthCallback = Effect.fn('ExecutorOAuth.settleCallback')(
  function* (input: {
    readonly identity: { readonly tenant: string; readonly subject: string }
    readonly state: string
    readonly providerError: string | null
    readonly providerErrorDescription: string | null
    readonly code: string | null
    readonly callbackDomain?: string
  }) {
    const state = OAuthState.make(input.state)
    if (input.providerError !== null || input.code === null) {
      yield* executorProgram(input.identity, (executor) =>
        executor.oauth.cancel(state),
      )
      return {
        ok: false as const,
        error:
          input.providerErrorDescription ??
          input.providerError ??
          'OAuth authorization was cancelled.',
      }
    }

    let connected: { readonly ok: true; readonly warning?: string } = {
      ok: true,
    }
    const code = input.code
    const connection = yield* executorProgram(input.identity, (executor) =>
      executor.oauth.complete({
        state,
        code,
        ...(input.callbackDomain === undefined
          ? {}
          : { callbackDomain: input.callbackDomain }),
      }),
    )
    if (connection.owner !== 'org') {
      const mirrorResult = yield* Effect.result(
        mirrorExecutorConnection({
          executorSlug: String(connection.integration),
          connectionName: String(connection.name),
          userId: input.identity.subject,
          workspaceId: input.identity.tenant,
          identityLabel: connection.identityLabel ?? null,
          scopes: connection.oauthScope?.split(' ').filter(Boolean) ?? null,
          expiresAtMs: connection.expiresAt ?? null,
        }),
      )
      if (Result.isFailure(mirrorResult)) {
        yield* Effect.sync(() =>
          logger.warn('connection.mirror_failed', {
            integration: String(connection.integration),
            workspaceId: input.identity.tenant,
            ...errorFields(mirrorResult.failure),
          }),
        )
      } else if (Option.isSome(mirrorResult.success)) {
        const { connectorId, mirroredAt } = mirrorResult.success.value
        if (String(connection.integration) === 'google_calendar') {
          const started = yield* Effect.promise(() =>
            startCalendarSync(
              appEnv,
              {
                workspaceId: input.identity.tenant,
                userId: input.identity.subject,
              },
              { kind: 'connect', mirroredAt },
            ),
          )
          if (started.isErr()) {
            connected = {
              ok: true,
              warning:
                'Google Calendar is connected, but its first sync could not start. Garden will try again within an hour.',
            }
          }
        }
        if (String(connection.integration) === GOOGLE_DRIVE_CONNECTOR) {
          const started = yield* Effect.promise(() =>
            startConnectorSync(
              appEnv,
              {
                workspaceId: input.identity.tenant,
                userId: input.identity.subject,
                connector: GOOGLE_DRIVE_CONNECTOR,
              },
              { kind: 'connect', mirroredAt },
            ),
          )
          if (started.isErr()) {
            connected = {
              ok: true,
              warning:
                'Google Drive is connected, but its first copy could not start. Garden will try again within an hour.',
            }
          }
        }
        if (connectorId === undefined) return connected
        const syncResult = yield* Effect.result(
          syncCapabilities(
            connectorId,
            input.identity.subject,
            input.identity.tenant,
          ),
        )
        if (Result.isFailure(syncResult)) {
          yield* Effect.sync(() =>
            logger.warn('connection.capability_sync_failed', {
              connectorId,
              workspaceId: input.identity.tenant,
              ...errorFields(syncResult.failure),
            }),
          )
        }
      }
    }
    return connected
  },
)

export const Route = createFileRoute('/api/oauth/callback')({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const params = new URL(request.url).searchParams
        const stateValue = params.get('state')
        if (!stateValue) {
          return Response.json(
            { error: 'Missing OAuth state' },
            { status: 400 },
          )
        }
        const callbackState = decodeOAuthCallbackState(stateValue)
        const workspaceId = callbackState?.orgSlug
        const workspaceContext = workspaceId
          ? await requireWorkspaceAccess(appContext, workspaceId)
          : await requireWorkspaceContext(appContext)
        if (workspaceContext instanceof Response) return workspaceContext
        const resolvedWorkspaceId =
          workspaceId ??
          ('workspaceId' in workspaceContext
            ? workspaceContext.workspaceId
            : null)
        if (!resolvedWorkspaceId) {
          return Response.json(
            { error: 'OAuth workspace could not be restored' },
            { status: 400 },
          )
        }

        const result = await Effect.runPromise(
          settleOAuthCallback({
            identity: {
              tenant: resolvedWorkspaceId,
              subject: workspaceContext.session.user.id,
            },
            state: callbackState?.state ?? stateValue,
            providerError: params.get('error'),
            providerErrorDescription: params.get('error_description'),
            code: params.get('code'),
            callbackDomain:
              params.get('domain') ?? params.get('site') ?? undefined,
          }),
        )
        return new Response(callbackHtml(result), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    },
  },
})
