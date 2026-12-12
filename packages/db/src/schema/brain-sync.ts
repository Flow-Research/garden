import { sql } from 'drizzle-orm'
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'

/** Kinds of Garden record the Brain sync copies into the Brain. */
export const brainSyncKindValues = [
  'person',
  'team',
  'task',
  'project',
] as const
export type BrainSyncKind = (typeof brainSyncKindValues)[number]

/**
 * One pending Brain sync note per changed entity. Triggers write it in the
 * same transaction as the change; the drainer deletes it once the Brain
 * matches Postgres (docs/concepts/features/brain-sync.md).
 */
export const brainSyncOutbox = pgTable(
  'brain_sync_outbox',
  {
    // No foreign key to organization: a trigger on a child table enqueues
    // while the workspace delete cascades, and the key check would reject it.
    workspaceId: uuid('workspace_id').notNull(),
    kind: text('kind').notNull().$type<BrainSyncKind>(),
    entityId: uuid('entity_id').notNull(),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    lastError: text('last_error'),
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.kind, t.entityId] }),
    index('brain_sync_outbox_due_idx').on(t.nextAttemptAt),
    check(
      'brain_sync_outbox_kind_check',
      sql`${t.kind} in ('person', 'team', 'task', 'project')`,
    ),
  ],
)
