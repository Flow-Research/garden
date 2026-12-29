import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  badRequest,
  forbidden,
  json,
  notFound,
  requireWorkspaceAccess,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { deleteProject, updateProject } from '@/lib/server/projects'
import { updateProjectBodySchema } from '@/lib/server/validation/projects'
import { parseJsonBody } from '@/lib/server/validation/common'
import { listProjectsForViewer } from '@/lib/server/queries/projects'
import { isWorkspaceManager } from '@/lib/server/team-access'
import { createGardenLogger, errorFields } from '@garden/observability/logger'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'project-api',
})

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
      DELETE: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(appContext)
        if (workspace instanceof Response) return workspace
        const access = await requireWorkspaceAccess(
          appContext,
          workspace.workspaceId,
        )
        if (access instanceof Response) return access
        if (!isWorkspaceManager(access.membership.role)) return forbidden()
        if (!z.string().uuid().safeParse(params.projectId).success)
          return badRequest('Invalid project ID')
        const result = await deleteProject(
          await appContext.db(),
          workspace.workspaceId,
          params.projectId,
        )
        return result.match({
          ok: (outcome) =>
            outcome.kind === 'deleted'
              ? new Response(null, { status: 204 })
              : notFound('Project not found'),
          err: (error) => {
            logger.error('project.delete.failed', errorFields(error))
            return json({ error: 'Project deletion failed' }, 500)
          },
        })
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
          err: (error) => {
            logger.error('project.update.failed', errorFields(error))
            return json({ error: 'Project update failed' }, 500)
          },
        })
      },
    },
  },
})
