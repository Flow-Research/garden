import { Result, type Result as ResultValue } from 'better-result'
import type { Db } from '@/lib/server/db'
import { deleteDriveSyncFolders } from '@/lib/server/queries/drive-sync'
import { DriveSyncError } from './errors'

/** Removes a member's Drive folder choice after Drive disconnects. */
export async function clearDriveSyncSelection(
  db: Db,
  input: { workspaceId: string; userId: string },
): Promise<ResultValue<void, DriveSyncError>> {
  return await Result.tryPromise({
    try: async () => {
      await deleteDriveSyncFolders(db, input)
    },
    catch: () =>
      new DriveSyncError({
        message: 'Could not clear the Drive folder choice.',
        status: 503,
      }),
  })
}
