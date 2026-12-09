import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  badRequest,
  json,
  requireWorkspaceAccess,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { createProject } from '@/lib/server/projects'
import {
  createProjectBodySchema,
  projectListQuerySchema,
} from '@/lib/server/validation/projects'
import { listProjectsForViewer } from '@/lib/server/queries/projects'
import { isWorkspaceManager } from '@/lib/server/team-access'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import {
  parseJsonBody,
  parseSearchParams,
} from '@/lib/server/validation/common'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'projects-api',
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
          projectListQuerySchema,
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
      POST: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(appContext)
        if (workspace instanceof Response) return workspace
        const access = await requireWorkspaceAccess(
          appContext,
          workspace.workspaceId,
        )
        if (access instanceof Response) return access
        const body = await parseJsonBody(
          request,
          createProjectBodySchema,
          'Invalid project payload',
        )
        if (body.isErr()) return badRequest(body.error.message)
        const result = await createProject(
          await appContext.db(),
          {
            workspaceId: workspace.workspaceId,
            viewerId: access.session.user.id,
            manager: isWorkspaceManager(access.membership.role),
          },
          body.value,
        )
        return result.match({
          ok: (outcome) => {
            switch (outcome.kind) {
              case 'saved':
                return json(outcome.project, 201)
              case 'invalid_lead':
                return badRequest(
                  'Lead must be a member or agent in this workspace',
                )
            }
          },
          err: (error) => {
            logger.error('project.create.failed', errorFields(error))
            return json({ error: 'Project creation failed' }, 500)
          },
        })
      },
    },
  },
})
