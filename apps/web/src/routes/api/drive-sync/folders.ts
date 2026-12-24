import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  badRequest,
  json,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import { listDriveFoldersForMember } from '@/lib/server/drive-sync/list-folders-service'
import { driveSyncErrorResponse } from '@/lib/server/drive-sync/http'
import { driveFolderListQuerySchema } from '@/lib/server/validation/drive-sync'
import { parseSearchParams } from '@/lib/server/validation/common'

/**
 * GET /api/drive-sync/folders — lists child folders and files of one personal
 * Drive folder so the member can choose what Garden will copy.
 */
export const Route = createFileRoute('/api/drive-sync/folders')({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(appContext)
        if (workspace instanceof Response) return workspace
        const search = parseSearchParams(
          request,
          driveFolderListQuerySchema,
          'Invalid Drive folder query',
        )
        if (search.isErr()) return badRequest(search.error.message)

        const result = await listDriveFoldersForMember({
          workspaceId: workspace.workspaceId,
          userId: workspace.session.user.id,
          parentId: search.value.parentId,
          ...(search.value.pageToken === undefined
            ? {}
            : { pageToken: search.value.pageToken }),
        })
        return result.match({
          ok: (page) => json(page),
          err: driveSyncErrorResponse,
        })
      },
    },
  },
})
