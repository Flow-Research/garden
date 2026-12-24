import { and, eq, sql } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'
import { connectorOwnerLockKey } from '@/lib/server/connector-sync/queries'

const DRIVE_CONNECTOR = 'google_drive'

export type DriveSyncFolderRow = {
  readonly folderId: string
  readonly name: string
}

const driveChoice = (input: { workspaceId: string; userId: string }) =>
  and(
    eq(schema.connectorSyncChoice.workspaceId, input.workspaceId),
    eq(schema.connectorSyncChoice.userId, input.userId),
    eq(schema.connectorSyncChoice.connector, DRIVE_CONNECTOR),
  )

/** Lists the folders one member chose to copy from Drive. */
export async function listDriveSyncFolders(
  db: Db,
  input: { workspaceId: string; userId: string },
): Promise<DriveSyncFolderRow[]> {
  const rows = await db
    .select({
      folderId: schema.connectorSyncChoice.sourceId,
      name: schema.connectorSyncChoice.name,
    })
    .from(schema.connectorSyncChoice)
    .where(driveChoice(input))
  return rows
}

/** Replaces one member's Drive folder choice in a single transaction. */
export async function replaceDriveSyncFolders(
  db: Db,
  input: {
    workspaceId: string
    userId: string
    folders: readonly DriveSyncFolderRow[]
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${connectorOwnerLockKey(
        {
          workspaceId: input.workspaceId,
          userId: input.userId,
          connector: DRIVE_CONNECTOR,
        },
      )}, 0))`,
    )
    await tx.delete(schema.connectorSyncChoice).where(driveChoice(input))
    if (input.folders.length === 0) return
    await tx.insert(schema.connectorSyncChoice).values(
      input.folders.map((folder) => ({
        workspaceId: input.workspaceId,
        userId: input.userId,
        connector: DRIVE_CONNECTOR,
        sourceId: folder.folderId,
        name: folder.name,
      })),
    )
  })
}
