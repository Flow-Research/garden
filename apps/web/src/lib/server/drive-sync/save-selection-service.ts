import { Result, type Result as ResultValue } from 'better-result'
import type { Db } from '@/lib/server/db'
import { confirmGoogleDriveMyDriveFolders } from '@/lib/server/google-drive-folder-reader'
import { runExecutor } from '@/lib/server/executor-runtime'
import { replaceDriveSyncFolders } from '@/lib/server/queries/drive-sync'
import { DriveSyncError } from './errors'

const MY_DRIVE = { folderId: 'root', name: 'My Drive' } as const

/**
 * Saves the folders this member wants Garden to copy. Choosing My Drive
 * stores only `root`, because that choice already includes every folder.
 */
export async function saveDriveSyncSelection(
  db: Db,
  input: {
    workspaceId: string
    userId: string
    folders: readonly { folderId: string; name: string }[]
  },
): Promise<
  ResultValue<{ folders: { folderId: string; name: string }[] }, DriveSyncError>
> {
  const folders = input.folders.some((folder) => folder.folderId === 'root')
    ? [MY_DRIVE]
    : input.folders.map((folder) => ({
        folderId: folder.folderId,
        name: folder.name,
      }))

  if (folders.length > 0) {
    const confirmed = await Result.tryPromise({
      try: async () =>
        await runExecutor(
          { tenant: input.workspaceId, subject: input.userId },
          (executor) =>
            confirmGoogleDriveMyDriveFolders(
              executor,
              folders.map((folder) => folder.folderId),
            ),
        ),
      catch: () =>
        new DriveSyncError({
          message: 'Could not check the Drive folder choice.',
          status: 502,
        }),
    })
    if (confirmed.isErr()) return Result.err(confirmed.error)
    if (confirmed.value.kind === 'unavailable') {
      return Result.err(
        new DriveSyncError({
          message: 'Connect personal Google Drive to choose folders.',
          status: 409,
        }),
      )
    }
    if (
      confirmed.value.kind !== 'confirmed' ||
      confirmed.value.folderIds.length !== folders.length
    ) {
      return Result.err(
        new DriveSyncError({
          message: 'Choose folders from My Drive.',
          status: 400,
        }),
      )
    }
  }

  const saved = await Result.tryPromise({
    try: async () => {
      await replaceDriveSyncFolders(db, {
        workspaceId: input.workspaceId,
        userId: input.userId,
        folders,
      })
      return { folders }
    },
    catch: () =>
      new DriveSyncError({
        message: 'Could not save the Drive folder choice.',
        status: 503,
      }),
  })
  return saved
}
