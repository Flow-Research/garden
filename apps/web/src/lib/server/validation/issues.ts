import {
  issueInsertSchema,
  issueSourceBindingInsertSchema,
  issuePrioritySchema,
  issueStatusSchema,
  issueUpdateSchema,
  uuidSchema,
} from '@garden/db/validation'
import { z } from 'zod'
import { isOrderKey } from '@garden/core/issues/order-key'
import {
  datetimeStringSchema,
  nonNegativeQueryIntSchema,
  parseJsonBody,
  parseSearchParams,
  positiveQueryIntSchema,
} from './common'

export { parseJsonBody, parseSearchParams }

const issueApiAssigneeTypeSchema = z.enum(['member', 'agent'])
const issueDueDateApiSchema = z.union([
  datetimeStringSchema,
  issueInsertSchema.shape.dueDate,
])

export const commentBodySchema = z
  .object({
    content: z.string().trim().min(1),
    type: z
      .enum(['comment', 'status_change', 'progress_update', 'system'])
      .optional(),
    parent_id: uuidSchema.optional().nullable(),
    attachment_ids: z.array(uuidSchema).optional(),
  })
  .strict()

/**
 * A reaction is one emoji. The longest standard emoji sequences (families,
 * tagged flags, skin-tone variants) fit well inside 32 UTF-16 units, so the
 * cap only rejects text that is not a single emoji.
 */
export const REACTION_EMOJI_MAX_LENGTH = 32

export const reactionBodySchema = z
  .object({
    emoji: z.string().trim().min(1).max(REACTION_EMOJI_MAX_LENGTH),
  })
  .strict()

export const issuesListSearchSchema = z.object({
  team_id: uuidSchema.optional(),
  /**
   * When true, only issues with a non-null team_id. Lets Teams › Issues ask
   * the server for team-scoped rows instead of fetching every workspace issue
   * and filtering client-side (issue #153).
   */
  has_team: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  status: issueStatusSchema.optional(),
  priority: issuePrioritySchema.optional(),
  assignee_id: uuidSchema.optional(),
  assignee_ids: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    )
    .pipe(z.array(uuidSchema))
    .optional(),
  creator_id: uuidSchema.optional(),
  open_only: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  limit: positiveQueryIntSchema.max(100).optional(),
  offset: nonNegativeQueryIntSchema.optional(),
})

export const createIssueBodySchema = z
  .object({
    title: issueInsertSchema.shape.title,
    description: issueInsertSchema.shape.description.optional().nullable(),
    status: issueInsertSchema.shape.status.optional(),
    priority: issueInsertSchema.shape.priority.optional(),
    assignee_type: issueApiAssigneeTypeSchema.optional().nullable(),
    assignee_id: issueInsertSchema.shape.assigneeId.optional().nullable(),
    team_id: issueInsertSchema.shape.teamId.optional().nullable(),
    parent_issue_id: issueInsertSchema.shape.parentId.optional().nullable(),
    project_id: issueInsertSchema.shape.projectId.optional().nullable(),
    due_date: issueDueDateApiSchema.optional().nullable(),
    attachment_ids: z.array(uuidSchema).optional(),
    auto_start: z.boolean().optional(),
  })
  .strict()

export const updateIssueBodySchema = z
  .object({
    title: issueUpdateSchema.shape.title.optional(),
    description: issueUpdateSchema.shape.description.optional().nullable(),
    status: issueUpdateSchema.shape.status.optional(),
    priority: issueUpdateSchema.shape.priority.optional(),
    assignee_type: issueApiAssigneeTypeSchema.optional().nullable(),
    assignee_id: issueUpdateSchema.shape.assigneeId.optional().nullable(),
    team_id: issueUpdateSchema.shape.teamId.optional().nullable(),
    parent_issue_id: issueUpdateSchema.shape.parentId.optional().nullable(),
    project_id: issueUpdateSchema.shape.projectId.optional().nullable(),
    position: z
      .string()
      .refine(isOrderKey, 'position must be an order key')
      .optional(),
    due_date: issueDueDateApiSchema.optional().nullable(),
  })
  .strict()
  .refine(
    (value) => Object.keys(value).length > 0,
    'No valid issue changes submitted',
  )

export const issueSubscriptionBodySchema = z
  .object({
    user_id: z.string().uuid().optional(),
    user_type: issueApiAssigneeTypeSchema.optional(),
  })
  .strict()

export const sourceBindingBodySchema = z
  .object({
    connector_id: issueSourceBindingInsertSchema.shape.connectorId,
    source_kind: issueSourceBindingInsertSchema.shape.sourceKind,
    external_id: issueSourceBindingInsertSchema.shape.externalId,
    external_url: z.string().trim().min(1).optional().nullable(),
  })
  .strict()

export const issueSearchQuerySchema = z.object({
  q: z.string().trim().min(1).optional(),
  limit: positiveQueryIntSchema.max(100).optional(),
  offset: nonNegativeQueryIntSchema.optional(),
  include_closed: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
})
