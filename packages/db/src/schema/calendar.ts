import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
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
import { user } from './users.js'
import { organization } from './workspaces.js'
import { meetingExtractionSchema } from '../validation/meeting-extraction.js'

const calendarSyncStatuses = [
  'idle',
  'syncing',
  'failed',
  'needs_reconnect',
] as const

export const calendarSyncState = pgTable(
  'calendar_sync_state',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    calendarKey: text('calendar_key'),
    syncToken: text('sync_token'),
    runId: text('run_id'),
    notesRunId: text('notes_run_id'),
    // Existing calendars start at rollout so their first scans stay staggered.
    weekNotesThrough: timestamp('week_notes_through', { withTimezone: true })
      .notNull()
      .defaultNow(),
    fullNotesThrough: timestamp('full_notes_through', { withTimezone: true })
      .notNull()
      .defaultNow(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    status: text('status', { enum: calendarSyncStatuses })
      .notNull()
      .default('idle'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    check(
      'calendar_sync_state_status_check',
      sql`${table.status} in ('idle', 'syncing', 'failed', 'needs_reconnect')`,
    ),
  ],
)

export const calendarEventLink = pgTable(
  'calendar_event_link',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    calendarKey: text('calendar_key').notNull(),
    googleEventId: text('google_event_id').notNull(),
    meetingKey: text('meeting_key').notNull(),
    meetingItemId: text('meeting_item_id'),
    cancelled: boolean('cancelled').notNull().default(false),
  },
  (table) => [
    primaryKey({
      name: 'calendar_event_link_pkey',
      columns: [
        table.workspaceId,
        table.userId,
        table.calendarKey,
        table.googleEventId,
      ],
    }),
    index('calendar_event_link_meeting_idx').on(
      table.workspaceId,
      table.meetingKey,
    ),
  ],
)

/** Guards saves of a Meeting, whose content lives in the Brain. */
export const calendarMeeting = pgTable(
  'calendar_meeting',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    meetingKey: text('meeting_key').notNull(),
    /**
     * Grows with each save that can take access away. The row outlives its
     * Meeting, so a save decided before the Meeting was deleted cannot bring
     * it back.
     */
    version: integer('version').notNull().default(0),
    /** Inbox checks attendance independently of a Meeting's published scope. */
    attendeeUserIds: uuid('attendee_user_ids').array(),
    /** Whether the Meeting's last lead copy had an incomplete guest list. */
    attendeesIncomplete: boolean('attendees_incomplete')
      .notNull()
      .default(false),
    /**
     * The audience a narrowing save is about to write. Brain has no
     * transaction across items, so notes reconciliation intersects with this
     * until that save finishes, and cannot restore a member it is removing.
     */
    pendingUserIds: uuid('pending_user_ids').array(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.meetingKey] })],
)

/** Tracks confirmed lead attachments so notes edits can sync without event edits. */
export const meetingNotes = pgTable(
  'meeting_notes',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    meetingKey: text('meeting_key').notNull(),
    fileId: text('file_id').notNull(),
    /** The confirmed event's organizer may differ from the lead syncing this file. */
    organizerUserId: uuid('organizer_user_id'),
    leadUserId: uuid('lead_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    calendarKey: text('calendar_key').notNull(),
    googleEventId: text('google_event_id').notNull(),
    /**
     * The Meeting start from the lead copy. Notes refresh covers only the
     * Calendar sync window; null until the lead next saves the Meeting.
     */
    occurredAt: timestamp('occurred_at', { withTimezone: true }),
    modifiedTime: text('modified_time'),
    /** Removed from the Meeting; reconciliation excludes it until the writer deletes it. */
    detaching: boolean('detaching').notNull().default(false),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.meetingKey, table.fileId],
    }),
    index('meeting_notes_lead_idx').on(table.workspaceId, table.leadUserId),
    index('meeting_notes_file_idx').on(table.workspaceId, table.fileId),
  ],
)

/** One review covers a Drive version and the Meetings attached at request time. */
export const meetingApproval = pgTable(
  'meeting_approval',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    fileId: text('file_id').notNull(),
    meetingKeys: text('meeting_keys').array().notNull(),
    modifiedTime: text('modified_time').notNull(),
    contentHash: text('content_hash').notNull(),
    /** A new membership cannot restore a previous submission. */
    submittedByMemberId: uuid('submitted_by_member_id'),
    requestedAt: timestamp('requested_at', { withTimezone: true }),
    status: text('status', {
      enum: ['kept_private', 'pending', 'approved', 'rejected', 'superseded'],
    })
      .notNull()
      .default('pending'),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Orders a file's reviews. Each insert takes its value under the file
     * lock, so the order follows the lock. Timestamps can repeat or move back,
     * and a JavaScript `Date` drops their microseconds.
     */
    seq: bigint('seq', { mode: 'number' })
      .notNull()
      .generatedAlwaysAsIdentity(),
  },
  (table) => [
    check(
      'meeting_approval_status_check',
      sql`${table.status} in ('kept_private', 'pending', 'approved', 'rejected', 'superseded')`,
    ),
    check(
      'meeting_approval_consent_check',
      sql`(${table.submittedByMemberId} is null) = (${table.requestedAt} is null)
        and (${table.status} <> 'approved' or ${table.submittedByMemberId} is not null)`,
    ),
    uniqueIndex('meeting_approval_pending_idx')
      .on(table.workspaceId, table.fileId)
      .where(sql`${table.status} = 'pending'`),
  ],
)

export const meetingExtraction = pgTable(
  'meeting_extraction',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    fileId: text('file_id').notNull(),
    contentHash: text('content_hash').notNull(),
    state: text('state', {
      enum: ['queued', 'resubmit', 'submitted', 'failed', 'refused'],
    })
      .notNull()
      .default('queued'),
    attempts: integer('attempts').notNull().default(0),
    failureReason: text('failure_reason'),
    findings:
      jsonb('findings').$type<
        import('zod').infer<typeof meetingExtractionSchema>
      >(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('meeting_extraction_version_unique').on(
      table.workspaceId,
      table.fileId,
      table.contentHash,
    ),
    index('meeting_extraction_state_idx').on(table.state, table.createdAt),
  ],
)
