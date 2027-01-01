import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  badRequest,
  json,
  requireWorkspaceContext,
} from '@/lib/server/control-plane'
import {
  attachDriveTopLevelFolders,
  listDriveSyncSelection,
} from '@/lib/server/drive-sync/list-selection-service'
import { saveDriveSyncSelection } from '@/lib/server/drive-sync/save-selection-service'
import { driveSyncErrorResponse } from '@/lib/server/drive-sync/http'
import { driveSyncSelectionBodySchema } from '@/lib/server/validation/drive-sync'
import { parseJsonBody } from '@/lib/server/validation/common'
import { appEnv } from '@/lib/server/env'
import { GOOGLE_DRIVE_CONNECTOR } from '@/lib/server/connector-sync/drive-adapter'
import { readConnectorSyncRun } from '@/lib/server/connector-sync/queries'
import { startConnectorSync } from '@/lib/server/connector-sync/schedule'

/**
 * GET/PUT /api/drive-sync/selection — reads or replaces the folders this
 * member chose. Saving starts a C6 copy of those folders.
 */
export const Route = createFileRoute('/api/drive-sync/selection')({
  server: {
    handlers: {
      GET: async ({ context }) => {
        const appContext = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(appContext)
        if (workspace instanceof Response) return workspace
        const db = await appContext.db()
        const owner = {
          workspaceId: workspace.workspaceId,
          userId: workspace.session.user.id,
          connector: GOOGLE_DRIVE_CONNECTOR,
        }
        const result = await listDriveSyncSelection(db, {
          workspaceId: owner.workspaceId,
          userId: owner.userId,
        })
        if (result.isErr()) return driveSyncErrorResponse(result.error)
        const run = await readConnectorSyncRun(db, owner)
        return json({
          folders: await attachDriveTopLevelFolders({
            workspaceId: workspace.workspaceId,
            userId: workspace.session.user.id,
            folders: result.value.folders,
          }),
          sync: {
            status: run?.status ?? null,
            lastError: run?.lastError ?? null,
            lastSyncedAt: run?.lastSyncedAt?.toISOString() ?? null,
            lastCopied: run?.lastCopied ?? 0,
            lastSkipped: run?.lastSkipped ?? 0,
            lastDeleted: run?.lastDeleted ?? 0,
            lastFailed: run?.lastFailed ?? 0,
          },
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
        if (appEnv.CONNECTOR_SYNC_WORKFLOW === undefined) {
          return json(
            {
              error: 'Drive folder choice is not available on this deployment.',
            },
            503,
          )
        }

        const result = await saveDriveSyncSelection(await appContext.db(), {
          workspaceId: workspace.workspaceId,
          userId: workspace.session.user.id,
          folders: body.value.folders,
        })
        if (result.isErr()) return driveSyncErrorResponse(result.error)
        const started = await startConnectorSync(
          appEnv,
          {
            workspaceId: workspace.workspaceId,
            userId: workspace.session.user.id,
            connector: GOOGLE_DRIVE_CONNECTOR,
          },
          { kind: 'save', savedAt: Date.now() },
        )
        if (started.isErr()) {
          return json(
            {
              error: 'Drive folder choice saved, but the copy could not start.',
            },
            502,
          )
        }
        return json({
          folders: await attachDriveTopLevelFolders({
            workspaceId: workspace.workspaceId,
            userId: workspace.session.user.id,
            folders: result.value.folders,
          }),
        })
      },
    },
  },
})
