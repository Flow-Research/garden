import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  json,
  notFound,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { getAgentActivityFeed } from '@/lib/server/agents/activity-service'

/**
 * Agent activity feed. Session + workspace resolve stay here; feed assembly
 * lives in activity-service / queries/agents.
 */
export const Route = createFileRoute('/api/agents/$id/activity')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const workspaceContext = await requireWorkspaceContext(appContext)
        if (workspaceContext instanceof Response) return workspaceContext
        const { workspaceId } = workspaceContext

        const result = await getAgentActivityFeed({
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
