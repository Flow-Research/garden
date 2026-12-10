import { sql } from 'drizzle-orm'
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'
import { organization } from './workspaces.js'
import { projectPriorityValues, projectStatusValues } from './project-values.js'
import { sqlValueList } from './sql-values.js'

/** A workspace-owned project grouping issues and automations. */
export const project = pgTable(
  'project',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    icon: text('icon'),
    status: text('status').notNull().default('planned'),
    priority: text('priority').notNull().default('none'),
    leadType: text('lead_type'),
    leadId: uuid('lead_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`)
      .$onUpdate(() => new Date()),
  },
  (table) => [
    unique('project_id_workspace_unique').on(table.id, table.workspaceId),
    index('project_workspace_idx').on(table.workspaceId),
    check(
      'project_status_check',
      sql`${table.status} in (${sqlValueList(projectStatusValues)})`,
    ),
    check(
      'project_priority_check',
      sql`${table.priority} in (${sqlValueList(projectPriorityValues)})`,
    ),
    check(
      'project_lead_check',
      sql`(${table.leadType} is null and ${table.leadId} is null) or (${table.leadType} is not null and ${table.leadType} in ('member', 'agent') and ${table.leadId} is not null)`,
    ),
  ],
)
