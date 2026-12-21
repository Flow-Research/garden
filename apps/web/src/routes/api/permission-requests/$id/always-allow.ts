import { Result, TaggedError } from 'better-result'
import { and, eq } from 'drizzle-orm'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import {
  capturePostHogEvent,
  capturePostHogHandledError,
} from '@/lib/posthog-server'
import { schema, type Db } from '@/lib/server/db'
import { json } from '@/lib/server/control-plane'
import {
  resolveConnectorWritePermissionRequests,
  teamOwnerApprovalScope,
} from '@/lib/server/permission-request'
import {
  requireWorkspaceMember,
  requireWorkspacePermission,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import { setToolGrant } from '@/lib/server/connections/tool-grant-service'

class AlwaysAllowError extends TaggedError('AlwaysAllowError')<{
  status: number
  message: string
  cause?: unknown
}>() {}

type ConnectorPermissionRequestRow = {
  id: string
  workspaceId: string
  agentId: string
  capabilityId: string
  connectorId: string
  toolName: string
}

/** Loads a pending connector approval with the fields needed to set a grant. */
async function loadConnectorPermissionRequest(db: Db, id: string) {
  return Result.tryPromise({
    try: async () => {
      const rows = await db
        .select({
          id: schema.permissionRequest.id,
          workspaceId: schema.agent.workspaceId,
          agentId: schema.permissionRequest.agentId,
          capabilityId: schema.permissionRequest.capabilityId,
        })
        .from(schema.permissionRequest)
        .innerJoin(
          schema.agent,
          eq(schema.agent.id, schema.permissionRequest.agentId),
        )
        .where(
          and(
            eq(schema.permissionRequest.id, id),
            eq(schema.permissionRequest.kind, 'connector_write'),
            eq(schema.permissionRequest.status, 'pending'),
          ),
        )
        .limit(1)
      const row = rows[0]
      if (!row || !row.capabilityId) return null
      // Derive connectorId and toolName from capability
      const capabilityRow = await db
        .select({
          connectorType: schema.capability.connectorType,
          name: schema.capability.name,
        })
        .from(schema.capability)
        .where(eq(schema.capability.id, row.capabilityId))
        .limit(1)
      const capability = capabilityRow[0]
      if (!capability) return null
      return {
        ...row,
        capabilityId: row.capabilityId,
        connectorId: capability.connectorType,
        toolName: capability.name,
      } satisfies ConnectorPermissionRequestRow
    },
    catch: (cause) =>
      new AlwaysAllowError({
        status: 500,
        message: 'Failed to load permission request',
        cause,
      }),
  })
}

export const Route = createFileRoute(
  '/api/permission-requests/$id/always-allow',
)({
  server: {
    handlers: {
      POST: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const db = await appContext.db()

        const requestResult = await loadConnectorPermissionRequest(db, params.id)
        if (requestResult.isErr()) {
          return json(
            { error: requestResult.error.message },
            requestResult.error.status,
          )
        }
        if (!requestResult.value) {
          return json({ error: 'Permission request not found' }, 404)
        }

        const pr = requestResult.value
        const access = await requireWorkspaceMember(
          appContext,
          pr.workspaceId,
        )
        if (access instanceof Response) return access

        // Always allow requires permissionManage (workspace owner/admin).
        const denied = await requireWorkspacePermission({
          appContext,
          request,
          workspaceId: pr.workspaceId,
          permissions: workspacePermissions.permissionManage,
        })
        // Team owner scope is not sufficient — always-allow is a persistent
        // grant that only workspace admins should set.
        if (denied) return denied

        // 1. Set the permission grant to allow for this agent + capability.
        const grantResult = await setToolGrant({
          db,
          workspaceId: pr.workspaceId,
          agentId: pr.agentId,
          connectorId: pr.connectorId,
          toolName: pr.toolName,
          trustLevel: 'allow',
          grantedBy: access.session.user.id,
        })
        if (grantResult.isErr()) {
          capturePostHogHandledError(appContext, {
            distinctId: access.session.user.id,
            workspaceId: pr.workspaceId,
            error: grantResult.error,
            properties: {
              operation: 'always_allow_grant',
              approval_id: pr.id,
              connector_id: pr.connectorId,
              tool_name: pr.toolName,
            },
          })
          return json(
            { error: grantResult.error.message },
            grantResult.error.status,
          )
        }

        // 2. Resolve the current approval request as approved.
        const resolutionResult = await resolveConnectorWritePermissionRequests({
          approved: true,
          actorUserId: access.session.user.id,
          db,
          permissionRequestId: pr.id,
          workspaceId: pr.workspaceId,
        })
        if (resolutionResult.isErr()) {
          capturePostHogHandledError(appContext, {
            distinctId: access.session.user.id,
            workspaceId: pr.workspaceId,
            error: resolutionResult.error,
            properties: {
              operation: 'always_allow_resolve',
              approval_id: pr.id,
            },
          })
          return json(
            { error: resolutionResult.error.message },
            resolutionResult.error.status,
          )
        }

        capturePostHogEvent(appContext, {
          distinctId: access.session.user.id,
          event: GARDEN_ANALYTICS_EVENTS.approvalResolved,
          workspaceId: pr.workspaceId,
          properties: {
            approval_id: pr.id,
            approval_kind: 'connector_write_always_allow',
            outcome: 'approved',
            connector_id: pr.connectorId,
            tool_name: pr.toolName,
          },
        })

        return Response.json({
          ok: true,
          invalidations: ['inbox', 'issues', 'connections'],
        })
      },
    },
  },
})