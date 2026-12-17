import { Result, type Result as ResultValue } from 'better-result'
import { and, eq } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'
import { withConnectorOwnerLock } from '@/lib/server/connector-sync/queries'
import { confirmGoogleDriveMyDriveFolders } from '@/lib/server/google-drive-folder-reader'
import { runExecutor } from '@/lib/server/executor-runtime'
import { DriveSyncError } from './errors'

const DRIVE_CONNECTOR = 'google_drive'
const MY_DRIVE = { folderId: 'root', name: 'My Drive' } as const

type DriveOwner = {
  readonly workspaceId: string
  readonly userId: string
}

type ChoiceEpoch = {
  readonly runId: string | null
  readonly choiceKey: string
}

const driveChoice = (input: DriveOwner) =>
  and(
    eq(schema.connectorSyncChoice.workspaceId, input.workspaceId),
    eq(schema.connectorSyncChoice.userId, input.userId),
    eq(schema.connectorSyncChoice.connector, DRIVE_CONNECTOR),
  )

const driveRun = (input: DriveOwner) =>
  and(
    eq(schema.connectorSyncRun.workspaceId, input.workspaceId),
    eq(schema.connectorSyncRun.userId, input.userId),
    eq(schema.connectorSyncRun.connector, DRIVE_CONNECTOR),
  )

type ChoiceStore = Pick<Db, 'select' | 'insert' | 'delete'>

async function readChoiceEpoch(
  db: ChoiceStore,
  input: DriveOwner,
): Promise<ChoiceEpoch> {
  const [run] = await db
    .select({ runId: schema.connectorSyncRun.runId })
    .from(schema.connectorSyncRun)
    .where(driveRun(input))
  const choices = await db
    .select({ folderId: schema.connectorSyncChoice.sourceId })
    .from(schema.connectorSyncChoice)
    .where(driveChoice(input))
  return {
    runId: run?.runId ?? null,
    choiceKey: choices
      .map((choice) => choice.folderId)
      .sort()
      .join(','),
  }
}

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
  const owner = {
    workspaceId: input.workspaceId,
    userId: input.userId,
    connector: DRIVE_CONNECTOR,
  }
  const folders = input.folders.some((folder) => folder.folderId === 'root')
    ? [MY_DRIVE]
    : input.folders.map((folder) => ({
        folderId: folder.folderId,
        name: folder.name,
      }))

  const epoch = await Result.tryPromise({
    try: () => readChoiceEpoch(db, input),
    catch: () =>
      new DriveSyncError({
        message: 'Could not load the Drive folder choice.',
        status: 503,
      }),
  })
  if (epoch.isErr()) return Result.err(epoch.error)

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

  return await Result.tryPromise({
    try: async () => {
      await withConnectorOwnerLock(db, owner, async (tx) => {
        const current = await readChoiceEpoch(tx, input)
        if (
          current.runId?.startsWith('disconnect:') ||
          current.runId !== epoch.value.runId ||
          current.choiceKey !== epoch.value.choiceKey
        ) {
          throw new DriveSyncError({
            message: 'Drive folder choice changed. Save again.',
            status: 409,
          })
        }
        await tx.delete(schema.connectorSyncChoice).where(driveChoice(input))
        if (folders.length === 0) return
        await tx.insert(schema.connectorSyncChoice).values(
          folders.map((folder) => ({
            workspaceId: input.workspaceId,
            userId: input.userId,
            connector: DRIVE_CONNECTOR,
            sourceId: folder.folderId,
            name: folder.name,
          })),
        )
      })
      return { folders }
    },
    catch: (cause) =>
      cause instanceof DriveSyncError
        ? cause
        : new DriveSyncError({
            message: 'Could not save the Drive folder choice.',
            status: 503,
          }),
  })
}
