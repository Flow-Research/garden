import { z } from 'zod'

const cursorSchema = z.string().trim().min(1).max(4096).optional()
const workspaceIdSchema = z.string().trim().min(1).max(128).optional()

export const inboxQuerySchema = z
  .object({
    cursor: cursorSchema,
    workspace_id: workspaceIdSchema,
  })
  .strict()
