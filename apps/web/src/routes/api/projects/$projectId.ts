import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  badRequest,
  json,
  notFound,
  requireWorkspaceAccess,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { listProjectsForViewer } from '@/lib/server/queries/projects'
import { isWorkspaceManager } from '@/lib/server/team-access'

export const Route = createFileRoute('/api/projects/$projectId')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(appContext)
        if (workspace instanceof Response) return workspace
        const access = await requireWorkspaceAccess(
          appContext,
          workspace.workspaceId,
        )
        if (access instanceof Response) return access
        if (!z.string().uuid().safeParse(params.projectId).success)
          return badRequest('Invalid project ID')

        const [project] = await listProjectsForViewer(await appContext.db(), {
          workspaceId: workspace.workspaceId,
          viewerId: access.session.user.id,
          manager: isWorkspaceManager(access.membership.role),
          projectId: params.projectId,
        })
        return project ? json(project) : notFound('Project not found')
      },
    },
  },
})
