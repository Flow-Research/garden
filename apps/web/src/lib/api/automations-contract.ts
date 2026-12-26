import { z } from 'zod'
import { publicRunFailureSchema } from '@garden/core/runs/failure'

/**
 * Wire contract for `/api/automations`. The server types its responses with
 * these schemas and the browser parses every response with them, so a shape
 * change fails in one place instead of as `undefined` in the UI.
 */

const isoDate = z.string()
const nullableIsoDate = isoDate.nullable()
const jsonObject = z.record(z.string(), z.unknown())

export const automationStatusSchema = z.enum(['active', 'paused', 'archived'])
export const automationPrioritySchema = z.enum([
  'urgent',
  'high',
  'medium',
  'low',
  'none',
])
export const automationConcurrencyPolicySchema = z.enum([
  'skip',
  'queue',
  'replace',
])
export const automationRunSourceSchema = z.enum([
  'schedule',
  'manual',
  'webhook',
  'api',
])
export const automationRunStatusSchema = z.enum([
  'pending',
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'skipped',
])

export const automationSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  project_id: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  assignee_agent_id: z.string(),
  priority: automationPrioritySchema,
  status: automationStatusSchema,
  concurrency_policy: automationConcurrencyPolicySchema,
  last_run_at: nullableIsoDate,
  created_by: z.string(),
  created_at: nullableIsoDate,
  updated_at: nullableIsoDate,
  system_prompt: z.string().nullable(),
  input_schema: z.unknown(),
  context_sources: z.unknown(),
  output_config: z.unknown(),
  execution_config: z.unknown(),
  notification_config: z.unknown(),
  scheduling_config: z.unknown(),
  tags: z.array(z.string()),
  category: z.string().nullable(),
  template_source: z.string().nullable(),
  next_run_at: nullableIsoDate,
  run_count: z.number(),
  success_count: z.number(),
  failure_count: z.number(),
  skip_count: z.number(),
  avg_duration_ms: z.number().nullable(),
  updated_by: z.string().nullable(),
  metadata: z.unknown(),
})

export const automationTriggerSchema = z.object({
  id: z.string(),
  automation_id: z.string(),
  kind: z.enum(['schedule', 'webhook', 'api']),
  enabled: z.boolean(),
  label: z.string().nullable(),
  cron_expression: z.string().nullable(),
  timezone: z.string().nullable(),
  next_run_at: nullableIsoDate,
  last_fired_at: nullableIsoDate,
  created_at: nullableIsoDate,
  updated_at: nullableIsoDate,
})

export const automationRunSchema = z.object({
  id: z.string(),
  automation_id: z.string(),
  trigger_id: z.string().nullable(),
  source: automationRunSourceSchema,
  status: automationRunStatusSchema,
  run_id: z.string().nullable(),
  triggered_at: nullableIsoDate,
  completed_at: nullableIsoDate,
  failure_reason: z.string().nullable(),
  failure: publicRunFailureSchema.nullable(),
  trigger_payload: z.unknown(),
  created_at: nullableIsoDate,
  result_json: jsonObject.nullable().optional(),
  usage_json: jsonObject.nullable().optional(),
  /** Decide analyses this run started, oldest first; each renders a card. */
  decide_analysis_run_ids: z.array(z.string()),
  /** Tokens the run spent, from its saved usage; null before any step. */
  total_tokens: z.number().nullable(),
  /** Model steps the run took, from its saved usage. */
  step_count: z.number().nullable(),
})

/** One square in the list's run strip. */
export const automationRecentRunSchema = z.object({
  id: z.string(),
  status: automationRunStatusSchema,
  triggered_at: nullableIsoDate,
})

export const automationListItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** First line of the saved prompt, or of the system prompt, cut short. */
  summary: z.string().nullable(),
  assignee_agent_id: z.string(),
  assignee_agent_name: z.string().nullable(),
  status: automationStatusSchema,
  last_run_at: nullableIsoDate,
  /** Next fire time across enabled schedules; null when off or unscheduled. */
  next_run_at: nullableIsoDate,
  /** Time zone of the schedule that fires next. */
  next_run_timezone: z.string().nullable(),
  /** The most recent scheduled fire time that produced no run, if any. */
  missed_run_at: nullableIsoDate,
  /** Status of the newest run that reached an end state. */
  last_finished_status: automationRunStatusSchema.nullable(),
  /** Up to seven runs, newest first. */
  recent_runs: z.array(automationRecentRunSchema).max(7),
})

export const automationListResponseSchema = z.object({
  automations: z.array(automationListItemSchema),
})

export const automationDetailResponseSchema = z.object({
  automation: automationSchema,
  triggers: z.array(automationTriggerSchema),
  runs: z.array(automationRunSchema),
  /** Most tokens one run may spend before Garden stops it. */
  run_token_budget: z.number(),
})

export const createAutomationResponseSchema = z.object({
  automation: automationSchema,
  trigger: automationTriggerSchema.nullable(),
})

/** One model step on the run page, built from the saved trace. */
export const automationRunStepSchema = z.object({
  step: z.number(),
  tools: z.array(
    z.object({
      /** Connector label, e.g. "GitHub"; null for Garden's own tools. */
      connector: z.string().nullable(),
      /** The tool's name in plain words, e.g. "list pull requests". */
      action: z.string(),
      ok: z.boolean().nullable(),
      /** Saved error type only; messages stay in the Worker logs. */
      error_type: z.string().nullable(),
      duration_ms: z.number().nullable(),
    }),
  ),
  /** Tokens this step added to the run total. */
  tokens: z.number().nullable(),
})

export const automationRunDetailResponseSchema = z.object({
  automation: z.object({ id: z.string(), title: z.string() }),
  run: automationRunSchema,
  steps: z.array(automationRunStepSchema),
  run_token_budget: z.number(),
  /** Share of input tokens served from cache, 0 to 1, when saved. */
  cached_input_share: z.number().nullable(),
})

export const automationRunListSchema = z.array(automationRunSchema)

export const automationTriggerListSchema = z.array(automationTriggerSchema)

export const automationErrorBodySchema = z.object({
  code: z.string().optional(),
  message: z.string(),
})

/**
 * The `{ ok, value | error }` envelope every automations route returns. The
 * value is checked separately against the route's own schema.
 */
export const automationEnvelopeSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: automationErrorBodySchema }),
])

export type AutomationStatus = z.infer<typeof automationStatusSchema>
export type AutomationPriority = z.infer<typeof automationPrioritySchema>
export type AutomationConcurrencyPolicy = z.infer<
  typeof automationConcurrencyPolicySchema
>
export type AutomationRunSource = z.infer<typeof automationRunSourceSchema>
export type AutomationRunStatus = z.infer<typeof automationRunStatusSchema>
export type Automation = z.infer<typeof automationSchema>
export type AutomationTrigger = z.infer<typeof automationTriggerSchema>
export type AutomationRun = z.infer<typeof automationRunSchema>
export type AutomationRunStep = z.infer<typeof automationRunStepSchema>
export type AutomationRunDetailResponse = z.infer<
  typeof automationRunDetailResponseSchema
>
export type AutomationRecentRun = z.infer<typeof automationRecentRunSchema>
export type AutomationListItem = z.infer<typeof automationListItemSchema>
export type AutomationListResponse = z.infer<
  typeof automationListResponseSchema
>
export type AutomationDetailResponse = z.infer<
  typeof automationDetailResponseSchema
>

const FINISHED_RUN_STATUSES: ReadonlySet<AutomationRunStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
])

/** Whether a run reached an end state; skipped runs never started. */
export function isFinishedRunStatus(status: AutomationRunStatus) {
  return FINISHED_RUN_STATUSES.has(status)
}

/** "Failing": the newest finished run failed. */
export function isFailingAutomation(item: AutomationListItem) {
  return item.last_finished_status === 'failed'
}

/** "Gone quiet": on, scheduled, and a scheduled run did not happen. */
export function isQuietAutomation(item: AutomationListItem) {
  return item.status === 'active' && item.missed_run_at !== null
}
