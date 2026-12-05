import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  json,
  notFound,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { getAgentAccessState } from '@/lib/server/agents/access-service'

/**
 * Agent access review. Session + workspace resolve stay here; capability /
 * grant assembly lives in access-service / queries/agents.
 */
export const Route = createFileRoute('/api/agents/$id/access')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const workspaceContext = await requireWorkspaceContext(appContext)
        if (workspaceContext instanceof Response) return workspaceContext
        const { workspaceId } = workspaceContext

        const result = await getAgentAccessState({
          db: await appContext.db(),
          workspaceId,
          agentId: params.id,
        })
        return result.match({
          ok: (value) => Response.json(value),
          err: (error) =>
            error.status === 404
              ? notFound(error.message)
              : json({ error: error.message }, error.status),
        })
      },
    },
  },
})
