import { pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { user } from './users.js'
import { organization } from './workspaces.js'

/**
 * Folders a member asked Garden to copy from their personal Google Drive.
 * Phase 1 stores the choice only. The Brain copy starts in a later slice.
 */
export const driveSyncFolder = pgTable(
  'drive_sync_folder',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    folderId: text('folder_id').notNull(),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.folderId],
    }),
  ],
)
