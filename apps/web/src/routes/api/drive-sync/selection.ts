import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  badRequest,
  json,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { listDriveSyncSelection } from '@/lib/server/drive-sync/list-selection-service'
import { saveDriveSyncSelection } from '@/lib/server/drive-sync/save-selection-service'
import { driveSyncErrorResponse } from '@/lib/server/drive-sync/http'
import { driveSyncSelectionBodySchema } from '@/lib/server/validation/drive-sync'
import { parseJsonBody } from '@/lib/server/validation/common'

/**
 * GET/PUT /api/drive-sync/selection — reads or replaces the folders this
 * member chose. Saving does not copy files into the Brain.
 */
export const Route = createFileRoute('/api/drive-sync/selection')({
  server: {
    handlers: {
      GET: async ({ context }) => {
        const appContext = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(appContext)
        if (workspace instanceof Response) return workspace
        const result = await listDriveSyncSelection(await appContext.db(), {
          workspaceId: workspace.workspaceId,
          userId: workspace.session.user.id,
        })
        return result.match({
          ok: (selection) => json(selection),
          err: driveSyncErrorResponse,
        })
      },
      PUT: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(appContext)
        if (workspace instanceof Response) return workspace
        const body = await parseJsonBody(
          request,
          driveSyncSelectionBodySchema,
          'Invalid Drive folder choice',
        )
        if (body.isErr()) return badRequest(body.error.message)

        const result = await saveDriveSyncSelection(await appContext.db(), {
          workspaceId: workspace.workspaceId,
          userId: workspace.session.user.id,
          folders: body.value.folders,
        })
        return result.match({
          ok: (selection) => json(selection),
          err: driveSyncErrorResponse,
        })
      },
    },
  },
})
