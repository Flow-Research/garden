import { Effect, Result, Schema } from 'effect'
import { createFileRoute } from '@tanstack/react-router'
import { syncCapabilities } from '@/lib/server/capability-sync'
import { appEnv } from '@/lib/server/env'
import { captureApiFailure, logApiFailure } from '@/lib/server/api-logging'
import { isAuthorizedInternalRequest } from '@/lib/server/internal-auth'

const CapabilitySyncBody = Schema.Struct({
  connectorId: Schema.String,
  userId: Schema.String,
  workspaceId: Schema.String,
})

const capabilitySyncErrorStatus = (code: string) => {
  switch (code) {
    case 'connector_not_found':
      return 404
    case 'sync_agent_not_found':
    case 'unclassified_tool':
      return 409
    default:
      return 500
  }
}

export const Route = createFileRoute('/api/internal/capability-sync')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (
          !(await isAuthorizedInternalRequest(
            request,
            appEnv.GARDEN_INTERNAL_SECRET,
          ))
        ) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 })
        }

        const rawBody = await request.text()
        const bodyResult = await Effect.runPromise(
          Effect.result(
            Schema.decodeUnknownEffect(
              Schema.fromJsonString(CapabilitySyncBody),
            )(rawBody),
          ),
        )
        if (Result.isFailure(bodyResult)) {
          return Response.json(
            { error: 'connectorId, userId, and workspaceId are required' },
            { status: 400 },
          )
        }

        const syncResult = await Effect.runPromise(
          Effect.result(
            syncCapabilities(
              bodyResult.success.connectorId,
              bodyResult.success.userId,
              bodyResult.success.workspaceId,
            ),
          ),
        )
        if (Result.isFailure(syncResult)) {
          const error = syncResult.failure
          const status = capabilitySyncErrorStatus(error.code)
          if (status >= 500) {
            await captureApiFailure({
              request,
              event: 'connector.capability_sync.failed',
              error,
            })
          } else {
            logApiFailure({
              request,
              event: 'connector.capability_sync.rejected',
              error,
              level: 'warn',
            })
          }
          return Response.json(
            { error: error.message, code: error.code },
            { status },
          )
        }

        return Response.json({ ok: true })
      },
    },
  },
})
