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
import { updateProject } from '@/lib/server/projects'
import { updateProjectBodySchema } from '@/lib/server/validation/projects'
import { parseJsonBody } from '@/lib/server/validation/common'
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
      PATCH: async ({ context, request, params }) => {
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
        const body = await parseJsonBody(
          request,
          updateProjectBodySchema,
          'Invalid project payload',
        )
        if (body.isErr()) return badRequest(body.error.message)
        const result = await updateProject(
          await appContext.db(),
          {
            workspaceId: workspace.workspaceId,
            viewerId: access.session.user.id,
            manager: isWorkspaceManager(access.membership.role),
          },
          params.projectId,
          body.value,
        )
        return result.match({
          ok: (outcome) => {
            switch (outcome.kind) {
              case 'saved':
                return json(outcome.project)
              case 'invalid_lead':
                return badRequest(
                  'Lead must be a member or agent in this workspace',
                )
              case 'not_found':
                return notFound('Project not found')
            }
          },
          err: () => json({ error: 'Project update failed' }, 500),
        })
      },
    },
  },
})
