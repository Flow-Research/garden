import { z } from 'zod'
import { getApiTransport } from './state'

const driveFolderSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
})

const driveFolderFileSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  copyable: z.boolean(),
})

const driveFolderPageSchema = z.object({
  folders: z.array(driveFolderSchema),
  files: z.array(driveFolderFileSchema).default([]),
  nextPageToken: z.string().min(1).optional(),
})

const driveSyncFolderSchema = z.object({
  folderId: z.string().min(1),
  name: z.string(),
  topLevelFolderId: z.string().min(1).optional(),
})

const driveSyncStatusSchema = z.object({
  status: z.enum(['idle', 'syncing', 'failed', 'needs_reconnect']).nullable(),
  lastError: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  lastCopied: z.number().int().nonnegative().default(0),
  lastSkipped: z.number().int().nonnegative().default(0),
  lastDeleted: z.number().int().nonnegative().default(0),
  lastFailed: z.number().int().nonnegative().default(0),
})

const driveSyncSelectionSchema = z.object({
  folders: z.array(driveSyncFolderSchema),
  sync: driveSyncStatusSchema.optional(),
})

export type DriveFolder = z.infer<typeof driveFolderSchema>
export type DriveFolderFile = z.infer<typeof driveFolderFileSchema>
export type DriveFolderPage = z.infer<typeof driveFolderPageSchema>
export type DriveSyncFolder = z.infer<typeof driveSyncFolderSchema>
export type DriveSyncSelection = z.infer<typeof driveSyncSelectionSchema>
export type DriveSyncStatus = z.infer<typeof driveSyncStatusSchema>

/** Lists one page of child folders and files under a personal Drive folder. */
export async function listDriveFolders(input: {
  parentId: string
  pageToken?: string
}): Promise<DriveFolderPage> {
  const search = new URLSearchParams({ parentId: input.parentId })
  if (input.pageToken) search.set('pageToken', input.pageToken)
  const response = await getApiTransport().request<unknown>(
    `/api/drive-sync/folders?${search.toString()}`,
  )
  return driveFolderPageSchema.parse(response)
}

/** Loads the folders this member chose for Garden to copy. */
export async function getDriveSyncSelection(): Promise<DriveSyncSelection> {
  const response = await getApiTransport().request<unknown>(
    '/api/drive-sync/selection',
  )
  return driveSyncSelectionSchema.parse(response)
}

/** Replaces the folders this member chose for Garden to copy. */
export async function saveDriveSyncSelection(
  folders: readonly DriveSyncFolder[],
): Promise<DriveSyncSelection> {
  const response = await getApiTransport().request<unknown>(
    '/api/drive-sync/selection',
    {
      method: 'PUT',
      body: JSON.stringify({
        folders: folders.map((folder) => ({
          folderId: folder.folderId,
          name: folder.name,
        })),
      }),
    },
  )
  return driveSyncSelectionSchema.parse(response)
}
