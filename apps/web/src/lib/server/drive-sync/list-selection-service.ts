import { Result, type Result as ResultValue } from 'better-result'
import type { Db } from '@/lib/server/db'
import { listDriveSyncFolders } from '@/lib/server/queries/drive-sync'
import { DriveSyncError } from './errors'

/** Loads the folders this member chose. An empty list means nothing will copy. */
export async function listDriveSyncSelection(
  db: Db,
  input: { workspaceId: string; userId: string },
): Promise<
  ResultValue<{ folders: { folderId: string; name: string }[] }, DriveSyncError>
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
