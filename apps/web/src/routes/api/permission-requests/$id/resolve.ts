import { Result, TaggedError } from 'better-result'
import { and, eq } from 'drizzle-orm'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { z } from 'zod'
import { archiveInboxItemsByKey } from '@garden/db/inbox'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import { appEnv } from '@/lib/server/env'
import {
  capturePostHogEvent,
  capturePostHogHandledError,
} from '@/lib/posthog-server'
import { schema, type Db } from '@/lib/server/db'
import { json } from '@/lib/server/control-plane'
import { parseJsonBody } from '@/lib/server/validation/common'
import { resumeIssueRunsAfterApproval } from '@garden/server/issues/run-service'
import {
  resolveConnectorWritePermissionRequests,
  teamOwnerApprovalScope,
} from '@/lib/server/permission-request'
import {
  loadAgentProposalRequest,
  resolveAgentProposalRequest,
} from '@/lib/server/agent-proposal-request'
import {
  requireWorkspaceMember,
  requireWorkspacePermission,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'

class PermissionResolveError extends TaggedError('PermissionResolveError')<{
  status: number
  message: string
  cause?: unknown
}>() {}

const resolvePermissionBodySchema = z.object({
  approved: z.boolean(),
})

type ConnectorPermissionRequestRow = {
  id: string
  workspaceId: string
}

/** Loads only connector approvals from the legacy mixed ledger. */
async function loadConnectorPermissionRequest(db: Db, id: string) {
  return Result.tryPromise({
    try: async () => {
      const rows = await db
        .select({
          id: schema.permissionRequest.id,
          workspaceId: schema.agent.workspaceId,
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
          ),
        )
        .limit(1)
      const row = rows[0]
      return row ? (row satisfies ConnectorPermissionRequestRow) : null
    },
    catch: (cause) =>
      new PermissionResolveError({
        status: 500,
        message: 'Failed to load connector permission request',
        cause,
      }),
  })
}

export const Route = createFileRoute('/api/permission-requests/$id/resolve')({
  server: {
    handlers: {
      POST: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const bodyResult = await parseJsonBody(
          request,
          resolvePermissionBodySchema,
          'Invalid permission resolve payload',
        )
        if (bodyResult.isErr()) {
          return json({ error: bodyResult.error.message }, 400)
        }

        const db = await appContext.db()
        const proposalRequestResult = await loadAgentProposalRequest({
          db,
          requestId: params.id,
        })
        if (proposalRequestResult.isErr()) {
          return json(
            { error: proposalRequestResult.error.message },
            proposalRequestResult.error.status,
          )
        }

        const proposalRequest = proposalRequestResult.value
        if (proposalRequest) {
          const access = await requireWorkspaceMember(
            appContext,
            proposalRequest.workspaceId,
            workspacePermissions.permissionManage,
          )
          if (access instanceof Response) return access

          const proposalResult = await resolveAgentProposalRequest({
            actorUserId: access.session.user.id,
            approved: bodyResult.value.approved,
            db,
            env: appEnv,
            requestId: proposalRequest.id,
            runActor: { type: 'member', id: access.session.user.id },
            workspaceId: proposalRequest.workspaceId,
          })
          if (proposalResult.isErr()) {
            capturePostHogHandledError(appContext, {
              distinctId: access.session.user.id,
              workspaceId: proposalRequest.workspaceId,
              error: proposalResult.error,
              properties: {
                operation: 'approval_resolve',
                approval_kind: 'agent_proposal',
                approval_id: proposalRequest.id,
              },
            })
            return json(
              { error: proposalResult.error.message },
              proposalResult.error.status,
            )
          }
          capturePostHogEvent(appContext, {
            distinctId: access.session.user.id,
            event: GARDEN_ANALYTICS_EVENTS.approvalResolved,
            workspaceId: proposalRequest.workspaceId,
            properties: {
              approval_id: proposalRequest.id,
              approval_kind: 'agent_proposal',
              outcome: bodyResult.value.approved ? 'approved' : 'denied',
              source_issue_id: proposalResult.value.sourceIssueId,
            },
          })
          await archiveInboxItemsByKey({
            db,
            workspaceId: proposalRequest.workspaceId,
            itemKeys: [`approval:${proposalRequest.id}`],
          })
          return Response.json({
            ok: true,
            invalidations: [
              'inbox',
              'agents',
              ...(proposalResult.value.sourceIssueId ? ['issues'] : []),
            ],
          })
        }

        const connectorRequestResult = await loadConnectorPermissionRequest(
          db,
          params.id,
        )
        if (connectorRequestResult.isErr()) {
          return json(
            { error: connectorRequestResult.error.message },
            connectorRequestResult.error.status,
          )
        }
        if (!connectorRequestResult.value) {
          return json({ error: 'Permission request not found' }, 404)
        }

        const connectorRequest = connectorRequestResult.value
        const access = await requireWorkspaceMember(
          appContext,
          connectorRequest.workspaceId,
        )
        if (access instanceof Response) return access

        // Workspace approvers decide any request. A Team owner decides only
        // requests their Team's agent policy held; other Team owners get 403.
        const denied = await requireWorkspacePermission({
          appContext,
          request,
          workspaceId: connectorRequest.workspaceId,
          permissions: workspacePermissions.permissionManage,
        })
        const teamScopeResult = denied
          ? await teamOwnerApprovalScope({
              db,
              workspaceId: connectorRequest.workspaceId,
              actorUserId: access.session.user.id,
              permissionRequestId: connectorRequest.id,
            })
          : Result.ok(null)
        if (teamScopeResult.isErr()) {
          return json(
            { error: teamScopeResult.error.message },
            teamScopeResult.error.status,
          )
        }
        if (denied && !teamScopeResult.value) return denied

        const resolutionResult = await resolveConnectorWritePermissionRequests({
          approved: bodyResult.value.approved,
          actorUserId: access.session.user.id,
          db,
          permissionRequestId: connectorRequest.id,
          ...(teamScopeResult.value ? { teamId: teamScopeResult.value } : {}),
          workspaceId: connectorRequest.workspaceId,
        })
        if (resolutionResult.isErr()) {
          capturePostHogHandledError(appContext, {
            distinctId: access.session.user.id,
            workspaceId: connectorRequest.workspaceId,
            error: resolutionResult.error,
            properties: {
              operation: 'approval_resolve',
              approval_kind: 'connector_write',
              approval_id: connectorRequest.id,
            },
          })
          return json(
            { error: resolutionResult.error.message },
            resolutionResult.error.status,
          )
        }
        for (const resolvedPermissionRequestId of resolutionResult.value
          .permissionRequestIds) {
          capturePostHogEvent(appContext, {
            distinctId: access.session.user.id,
            event: GARDEN_ANALYTICS_EVENTS.approvalResolved,
            workspaceId: connectorRequest.workspaceId,
            properties: {
              approval_id: resolvedPermissionRequestId,
              approval_kind: 'connector_write',
              outcome: bodyResult.value.approved ? 'approved' : 'denied',
              batch_size: resolutionResult.value.permissionRequestIds.length,
            },
          })
        }
        await archiveInboxItemsByKey({
          db,
          workspaceId: connectorRequest.workspaceId,
          itemKeys: [`approval:${connectorRequest.id}`],
        })

        const { runIds } = resolutionResult.value
        const resumeResult =
          runIds.length === 0
            ? Result.ok({ resumedRunIds: [] })
            : await resumeIssueRunsAfterApproval(appEnv, {
                workspaceId: connectorRequest.workspaceId,
                runIds,
                permissionRequestIds:
                  resolutionResult.value.permissionRequestIds,
                approved: bodyResult.value.approved,
                actor: { type: 'member', id: access.session.user.id },
              })
        if (resumeResult.isErr()) {
          capturePostHogHandledError(appContext, {
            distinctId: access.session.user.id,
            workspaceId: connectorRequest.workspaceId,
            error: resumeResult.error,
            properties: {
              operation: 'approval_resume_run',
              approval_kind: 'connector_write',
              approval_id: connectorRequest.id,
            },
          })
          return json(
            {
              error:
                'Your decision was saved, but the waiting run did not resume. Stop the run and start it again.',
            },
            502,
          )
        }

        return Response.json({
          ok: true,
          invalidations: ['inbox', 'issues'],
        })
      },
    },
  },
})
