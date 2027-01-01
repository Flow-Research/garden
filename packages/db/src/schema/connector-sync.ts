import { sql } from 'drizzle-orm'
import {
  check,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { sqlValueList } from './sql-values.js'
import { user } from './users.js'
import { organization } from './workspaces.js'

export const connectorSyncStatuses = [
  'idle',
  'syncing',
  'failed',
  'needs_reconnect',
] as const

/**
 * Sources a member asked Garden to copy from one personal connector.
 * Drive folder ids, Gmail labels, and GitHub repositories share this row.
 */
export const connectorSyncChoice = pgTable(
  'connector_sync_choice',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    connector: text('connector').notNull(),
    sourceId: text('source_id').notNull(),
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
      columns: [
        table.workspaceId,
        table.userId,
        table.connector,
        table.sourceId,
      ],
    }),
  ],
)

/** One member's durable sync cursor and claim for a personal connector. */
export const connectorSyncRun = pgTable(
  'connector_sync_run',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    connector: text('connector').notNull(),
    cursor: text('cursor'),
    runId: text('run_id'),
    status: text('status', { enum: connectorSyncStatuses })
      .notNull()
      .default('idle'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    lastError: text('last_error'),
    lastCopied: integer('last_copied').notNull().default(0),
    lastSkipped: integer('last_skipped').notNull().default(0),
    lastDeleted: integer('last_deleted').notNull().default(0),
    lastFailed: integer('last_failed').notNull().default(0),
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
      columns: [table.workspaceId, table.userId, table.connector],
    }),
    check(
      'connector_sync_run_status_check',
      sql`${table.status} in (${sqlValueList(connectorSyncStatuses)})`,
    ),
    check(
      'connector_sync_run_counts_check',
      sql`${table.lastCopied} >= 0 and ${table.lastSkipped} >= 0 and ${table.lastDeleted} >= 0 and ${table.lastFailed} >= 0`,
    ),
  ],
)

/**
 * Last saved version of one copied connector item. Postgres stores no item
 * text, titles, or emails.
 */
export const connectorSyncItem = pgTable(
  'connector_sync_item',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    connector: text('connector').notNull(),
    itemId: text('item_id').notNull(),
    version: text('version').notNull(),
    brainKey: text('brain_key').notNull(),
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
      columns: [table.workspaceId, table.userId, table.connector, table.itemId],
    }),
  ],
)
