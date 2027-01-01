import { Result, type Result as ResultValue } from 'better-result'
import type { Db } from '@/lib/server/db'
import { resolveGoogleDriveTopLevelFolders } from '@/lib/server/google-drive-folder-reader'
import { runExecutor } from '@/lib/server/executor-runtime'
import { listDriveSyncFolders } from '@/lib/server/queries/drive-sync'
import { DriveSyncError } from './errors'

export type DriveSyncSelectionFolder = {
  readonly folderId: string
  readonly name: string
  readonly topLevelFolderId?: string
}

/** Loads the folders this member chose. An empty list means nothing will copy. */
export async function listDriveSyncSelection(
  db: Db,
  input: { workspaceId: string; userId: string },
): Promise<
  ResultValue<{ folders: DriveSyncSelectionFolder[] }, DriveSyncError>
> {
  const listed = await Result.tryPromise({
    try: async () => await listDriveSyncFolders(db, input),
    catch: () =>
      new DriveSyncError({
        message: 'Could not load the Drive folder choice.',
        status: 503,
      }),
  })
  return listed.map((folders) => ({ folders }))
}

/**
 * Adds the My Drive child that contains each chosen folder. A Drive miss
 * leaves the saved choice intact so Manage can still load.
 */
export async function attachDriveTopLevelFolders(input: {
  workspaceId: string
  userId: string
  folders: readonly DriveSyncSelectionFolder[]
}): Promise<DriveSyncSelectionFolder[]> {
  const nestedIds = input.folders
    .map((folder) => folder.folderId)
    .filter((folderId) => folderId !== 'root')
  if (nestedIds.length === 0) return [...input.folders]

  const resolved = await Result.tryPromise({
    try: async () =>
      await runExecutor(
        { tenant: input.workspaceId, subject: input.userId },
        (executor) => resolveGoogleDriveTopLevelFolders(executor, nestedIds),
      ),
    catch: () =>
      new DriveSyncError({
        message: 'Could not resolve Drive folder parents.',
        status: 502,
      }),
  })
  if (resolved.isErr() || resolved.value.kind !== 'resolved') {
    return [...input.folders]
  }

  const topLevelById = new Map(
    resolved.value.folders.map((folder) => [
      folder.folderId,
      folder.topLevelFolderId,
    ]),
  )
  return input.folders.map((folder) => {
    const topLevelFolderId = topLevelById.get(folder.folderId)
    return topLevelFolderId === undefined
      ? folder
      : { ...folder, topLevelFolderId }
  })
}
