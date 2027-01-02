import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  parseJsonBody,
  updateAgentBodySchema,
} from '@/lib/server/validation/agents'
import { refreshChatThreadPromptConfig } from '@/lib/server/chat-agents'
import { logApiFailure } from '@/lib/server/api-logging'
import {
  badRequest,
  notFound,
  requireWorkspaceAccess,
} from '@/lib/server/control-plane'
import {
  requireWorkspaceMember,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import { getAgentRecord } from '@/lib/server/agents/get-service'
import { updateWorkspaceAgent } from '@/lib/server/agents/update-service'
import { getAgentWorkspaceHost } from '@/lib/server/queries/agents'

/**
 * `/api/agents/$id` get/update. Auth + Zod here; row writes in agents
 * services / queries. Prompt refresh stays a best-effort post-success route
 * side effect.
 */
export const Route = createFileRoute('/api/agents/$id')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const db = await appContext.db()
        const result = await getAgentRecord(db, params.id)
        if (result.isErr()) {
          return notFound(result.error.message)
        }

        const access = await requireWorkspaceAccess(
          appContext,
          result.value.workspaceId,
        )
        if (access instanceof Response) return access

        return Response.json(result.value.agent)
      },
      PUT: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const bodyResult = await parseJsonBody(
          request,
          updateAgentBodySchema,
          'Invalid agent payload',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)
        const body = bodyResult.value

        const db = await appContext.db()
        const existingAgent = await getAgentWorkspaceHost(db, params.id)
        if (!existingAgent) return notFound('Agent not found')

        const access = await requireWorkspaceMember(
          appContext,
          existingAgent.workspaceId,
          workspacePermissions.agentManage,
        )
        if (access instanceof Response) return access

        const updateResult = await updateWorkspaceAgent({
          db,
          agentId: params.id,
          workspaceId: existingAgent.workspaceId,
          hostName: existingAgent.hostName,
          body,
        })
        if (updateResult.isErr()) {
          return Response.json(
            { error: updateResult.error.message },
            { status: updateResult.error.status },
          )
        }

        const { agent, hostName, threadIds: threadLookup } = updateResult.value
        if (threadLookup.isErr()) {
          logApiFailure({
            request,
            event: 'agent.update.thread_lookup_failed',
            fields: { agentId: params.id },
            error: threadLookup.error,
            level: 'warn',
          })
        } else if (hostName) {
          const threadIds = threadLookup.value
          const refreshResults = await Promise.allSettled(
            threadIds.map((threadId) =>
              refreshChatThreadPromptConfig({
                threadId,
                hostName,
              }),
            ),
          )
          for (const [index, result] of refreshResults.entries()) {
            const threadId = threadIds[index]
            if (result.status === 'rejected' && threadId !== undefined) {
              logApiFailure({
                request,
                event: 'agent.update.prompt_refresh_failed',
                fields: {
                  agentId: params.id,
                  threadId,
                },
                error: result.reason,
                level: 'warn',
              })
            }
          }
        }

        return Response.json(agent)
      },
    },
  },
})
