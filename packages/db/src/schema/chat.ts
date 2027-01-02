import { sql } from 'drizzle-orm'
import {
  check,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { agent } from './agents.js'
import { issue } from './issues.js'
import { user } from './users.js'
import { organization } from './workspaces.js'

// Threads bind to a specific `agent` row by id. The host DO name is derived
// from the agent row at the API edge (so the wire still carries a stable
// host identifier without duplicating it in this table).
export const chatThread = pgTable(
  'chat_thread',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => user.id),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agent.id),
    primaryIssueId: uuid('primary_issue_id').references(() => issue.id, {
      onDelete: 'set null',
    }),
    runtimeKind: text('runtime_kind').notNull().default('chat'),
    /** Names the chat's `ChatSubAgent` facet. Always equal to `id`. */
    runtimeKey: uuid('runtime_key').notNull(),
    title: text('title').notNull(),
    lastMessage: text('last_message').notNull().default(''),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', {
      withTimezone: true,
      mode: 'date',
    })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp('updated_at', {
      withTimezone: true,
      mode: 'date',
    })
      .notNull()
      .default(sql`now()`)
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('chat_thread_workspace_owner_idx').on(
      table.workspaceId,
      table.ownerUserId,
    ),
    index('chat_thread_workspace_updated_idx').on(
      table.workspaceId,
      table.updatedAt,
    ),
    index('chat_thread_agent_idx').on(table.agentId),
    index('chat_thread_primary_issue_idx').on(table.primaryIssueId),
    check(
      'chat_thread_runtime_kind_check',
      sql`${table.runtimeKind} in ('chat', 'issue_run')`,
    ),
    check(
      'chat_thread_runtime_key_is_id',
      sql`${table.runtimeKey} = ${table.id}`,
    ),
    // Issue IDs name the shared runtimes that issue chats used before 0089.
    check(
      'chat_thread_id_is_not_issue_id',
      sql`${table.id} is distinct from ${table.primaryIssueId}`,
    ),
    check(
      'chat_thread_title_nonempty',
      sql`char_length(trim(${table.title})) > 0`,
    ),
  ],
)

/** A thread owner's rating of one assistant reply in the chat transcript. */
export const chatMessageRating = pgTable(
  'chat_message_rating',
  {
    threadId: uuid('thread_id')
      .notNull()
      .references(() => chatThread.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    rating: text('rating', { enum: ['up', 'down'] }).notNull(),
    modelId: text('model_id'),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.userId, table.messageId] }),
    check(
      'chat_message_rating_value_check',
      sql`${table.rating} in ('up', 'down')`,
    ),
  ],
)
