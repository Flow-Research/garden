import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  badRequest,
  json,
  requireWorkspaceAccess,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { listProjectsForViewer } from '@/lib/server/queries/projects'
import { isWorkspaceManager } from '@/lib/server/team-access'
import { parseSearchParams } from '@/lib/server/validation/common'

const projectListQuery = z.object({
  status: z
    .enum(['planned', 'in_progress', 'paused', 'completed', 'cancelled'])
    .optional(),
})

export const Route = createFileRoute('/api/projects')({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(appContext, {
          missingWorkspaceResponse: () => json({ projects: [], total: 0 }),
        })
        if (workspace instanceof Response) return workspace
        const access = await requireWorkspaceAccess(
          appContext,
          workspace.workspaceId,
        )
        if (access instanceof Response) return access
        const search = parseSearchParams(
          request,
          projectListQuery,
          'Invalid project query',
        )
        if (search.isErr()) return badRequest(search.error.message)

        const projects = await listProjectsForViewer(await appContext.db(), {
          workspaceId: workspace.workspaceId,
          viewerId: access.session.user.id,
          manager: isWorkspaceManager(access.membership.role),
          status: search.value.status,
        })
        return json({ projects, total: projects.length })
      },
    },
  },
})
