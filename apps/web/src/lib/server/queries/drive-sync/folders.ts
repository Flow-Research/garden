import { and, eq } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'

export type DriveSyncFolderRow = {
  readonly folderId: string
  readonly name: string
}

/** Lists the folders one member chose to copy from Drive. */
export async function listDriveSyncFolders(
  db: Db,
  input: { workspaceId: string; userId: string },
): Promise<DriveSyncFolderRow[]> {
  return await db
    .select({
      folderId: schema.driveSyncFolder.folderId,
      name: schema.driveSyncFolder.name,
    })
    .from(schema.driveSyncFolder)
    .where(
      and(
        eq(schema.driveSyncFolder.workspaceId, input.workspaceId),
        eq(schema.driveSyncFolder.userId, input.userId),
      ),
    )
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
    await tx
      .delete(schema.driveSyncFolder)
      .where(
        and(
          eq(schema.driveSyncFolder.workspaceId, input.workspaceId),
          eq(schema.driveSyncFolder.userId, input.userId),
        ),
      )
    if (input.folders.length === 0) return
    await tx.insert(schema.driveSyncFolder).values(
      input.folders.map((folder) => ({
        workspaceId: input.workspaceId,
        userId: input.userId,
        folderId: folder.folderId,
        name: folder.name,
      })),
    )
  })
}

/** Drops one member's Drive folder choice after they disconnect Drive. */
export async function deleteDriveSyncFolders(
  db: Db,
  input: { workspaceId: string; userId: string },
): Promise<void> {
  await db
    .delete(schema.driveSyncFolder)
    .where(
      and(
        eq(schema.driveSyncFolder.workspaceId, input.workspaceId),
        eq(schema.driveSyncFolder.userId, input.userId),
      ),
    )
}
