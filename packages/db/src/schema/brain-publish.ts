import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { brainWriteProposal } from './brain-telemetry.js'
import { organization } from './workspaces.js'

/** Durable publication work created by an approved Brain proposal. */
export const brainPublishJob = pgTable(
  'brain_publish_job',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id),
    proposalId: uuid('proposal_id')
      .notNull()
      .references(() => brainWriteProposal.id),
    operationKey: text('operation_key').notNull(),
    approvedVersion: integer('approved_version').notNull(),
    status: text('status', {
      enum: ['pending', 'published', 'failed'],
    })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('brain_publish_job_proposal_unique').on(table.proposalId),
    uniqueIndex('brain_publish_job_operation_unique').on(
      table.workspaceId,
      table.operationKey,
    ),
    index('brain_publish_job_due_idx').on(table.nextAttemptAt),
    check(
      'brain_publish_job_status_check',
      sql`${table.status} in ('pending', 'published', 'failed')`,
    ),
    check(
      'brain_publish_job_version_check',
      sql`${table.approvedVersion} >= 0`,
    ),
    check('brain_publish_job_attempts_check', sql`${table.attempts} >= 0`),
  ],
)
