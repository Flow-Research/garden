import { Result, type Result as ResultValue } from 'better-result'
import type { Db } from '@/lib/server/db'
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
