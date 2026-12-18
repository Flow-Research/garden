import { Result, type Result as ResultValue } from 'better-result'
import { listGoogleDriveFolderContents } from '@/lib/server/google-drive-folder-reader'
import { runExecutor } from '@/lib/server/executor-runtime'
import { DriveSyncError } from './errors'

/** Lists one page of child folders and files from the member's personal Drive. */
export async function listDriveFoldersForMember(input: {
  workspaceId: string
  userId: string
  parentId: string
  pageToken?: string
}): Promise<
  ResultValue<
    {
      folders: { id: string; name: string }[]
      files: { id: string; name: string; copyable: boolean }[]
      nextPageToken?: string
    },
    DriveSyncError
  >
> {
  const listed = await Result.tryPromise({
    try: async () =>
      await runExecutor(
        { tenant: input.workspaceId, subject: input.userId },
        (executor) =>
          listGoogleDriveFolderContents(executor, {
            parentId: input.parentId,
            ...(input.pageToken === undefined
              ? {}
              : { pageToken: input.pageToken }),
          }),
      ),
    catch: () =>
      new DriveSyncError({
        message: 'Could not list Drive folders.',
        status: 502,
      }),
  })
  if (listed.isErr()) return Result.err(listed.error)

  const page = listed.value
  if (page.kind === 'unavailable') {
    return Result.err(
      new DriveSyncError({
        message: 'Connect personal Google Drive to choose folders.',
        status: 409,
      }),
    )
  }
  if (page.kind !== 'page') {
    return Result.err(
      new DriveSyncError({
        message: 'That Drive folder is no longer available.',
        status: 404,
      }),
    )
  }

  return Result.ok({
    folders: page.page.folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
    })),
    files: page.page.files.map((file) => ({
      id: file.id,
      name: file.name,
      copyable: file.copyable,
    })),
    ...(page.page.nextPageToken === undefined
      ? {}
      : { nextPageToken: page.page.nextPageToken }),
  })
}
