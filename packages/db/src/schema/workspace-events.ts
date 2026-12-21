import { sql } from 'drizzle-orm'
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import { organization } from './workspaces.js'

/**
 * One append-only workspace event. Producers insert it in the transaction that
 * makes the change; consumers read it through their own delivery rows.
 */
export const workspaceEvent = pgTable(
  'workspace_event',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigint('seq', { mode: 'number' })
      .notNull()
      .generatedAlwaysAsIdentity(),
    // Deliberately no organization FK: an event outlives a deleted workspace
    // so delivery can park it as a permanent workspace failure.
    workspaceId: uuid('workspace_id').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    scopeKind: text('scope_kind').notNull(),
    scopeId: uuid('scope_id'),
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('workspace_event_dedupe_idx').on(
      table.workspaceId,
      table.type,
      table.dedupeKey,
    ),
    index('workspace_event_workspace_seq_idx').on(table.workspaceId, table.seq),
    index('workspace_event_created_at_idx').on(table.createdAt),
    check(
      'workspace_event_scope_check',
      sql`(${table.scopeKind} = 'workspace' and ${table.scopeId} is null) or (${table.scopeKind} in ('team', 'owner', 'private') and ${table.scopeId} is not null)`,
    ),
    check(
      'workspace_event_type_check',
      sql`${table.type} in ('meeting.notes.ready.v1', 'meeting.notes.detached.v1', 'meeting.notes.deleted.v1')`,
    ),
  ],
)

/** One registered consumer and the highest seq it has fully processed. */
export const workspaceEventConsumer = pgTable('workspace_event_consumer', {
  consumerId: text('consumer_id').primaryKey(),
  position: bigint('position', { mode: 'number' }).notNull().default(0),
  registeredAt: timestamp('registered_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
})

/** One delivery of one event to one registered consumer. */
export const workspaceEventDelivery = pgTable(
  'workspace_event_delivery',
  {
    consumerId: text('consumer_id').notNull(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => workspaceEvent.id, { onDelete: 'cascade' }),
    eventSeq: bigint('event_seq', { mode: 'number' }).notNull(),
    state: text('state')
      .notNull()
      .default('pending')
      .$type<'pending' | 'leased' | 'done' | 'parked'>(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', {
      withTimezone: true,
      mode: 'date',
    })
      .notNull()
      .defaultNow(),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'date' }),
    leaseToken: uuid('lease_token'),
    lastError: text('last_error'),
    parkedAt: timestamp('parked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.consumerId, table.eventId] }),
    index('workspace_event_delivery_due_idx').on(
      table.state,
      table.nextAttemptAt,
    ),
    index('workspace_event_delivery_consumer_seq_idx').on(
      table.consumerId,
      table.eventSeq,
    ),
    check(
      'workspace_event_delivery_state_check',
      sql`${table.state} in ('pending', 'leased', 'done', 'parked')`,
    ),
  ],
)

/**
 * Durable occurrence counters for producers that must keep distinct event
 * identities after older workspace_event rows are pruned.
 */
export const workspaceEventOccurrence = pgTable(
  'workspace_event_occurrence',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: bigint('value', { mode: 'number' }).notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.key] })],
)
