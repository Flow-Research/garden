import { z } from 'zod'
import { isDriveFolderId } from '@/lib/server/google-drive-folder-reader'

export const driveFolderIdSchema = z
  .string()
  .trim()
  .refine(isDriveFolderId, 'Invalid Drive folder id')

export const driveFolderListQuerySchema = z
  .object({
    parentId: driveFolderIdSchema.default('root'),
    pageToken: z.string().trim().min(1).optional(),
  })
  .strict()

export const driveSyncFolderSchema = z
  .object({
    folderId: driveFolderIdSchema,
    name: z.string().trim().min(1),
  })
  .strict()

export const driveSyncSelectionBodySchema = z
  .object({
    folders: z.array(driveSyncFolderSchema).max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set<string>()
    for (const folder of value.folders) {
      if (ids.has(folder.folderId)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Duplicate Drive folder id',
          path: ['folders'],
        })
        return
      }
      ids.add(folder.folderId)
    }
  })
