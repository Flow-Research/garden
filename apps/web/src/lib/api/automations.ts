import { ApiError } from './errors'
import { getApiTransport } from './state'
import type { z } from 'zod'
import {
  automationDetailResponseSchema,
  automationEnvelopeSchema,
  automationListResponseSchema,
  automationRunDetailResponseSchema,
  automationRunListSchema,
  automationRunSchema,
  automationSchema,
  automationTriggerSchema,
  createAutomationResponseSchema,
  type Automation,
  type AutomationConcurrencyPolicy,
  type AutomationDetailResponse,
  type AutomationListResponse,
  type AutomationPriority,
  type AutomationRun,
  type AutomationRunDetailResponse,
  type AutomationStatus,
  type AutomationTrigger,
} from './automations-contract'

export type {
  Automation,
  AutomationConcurrencyPolicy,
  AutomationDetailResponse,
  AutomationListItem,
  AutomationListResponse,
  AutomationPriority,
  AutomationRecentRun,
  AutomationRun,
  AutomationRunDetailResponse,
  AutomationRunSource,
  AutomationRunStep,
  AutomationRunStatus,
  AutomationStatus,
  AutomationTrigger,
} from './automations-contract'

export type CreateAutomationRequest = {
  title: string
  description?: string | null
  assignee_agent_id: string
  priority?: AutomationPriority
  project_id?: string | null
  status?: AutomationStatus
  concurrency_policy?: AutomationConcurrencyPolicy
  trigger?: CreateAutomationTriggerRequest

  system_prompt?: string | null
  input_schema?: unknown
  context_sources?: unknown
  output_config?: unknown
  execution_config?: unknown
  notification_config?: unknown
  scheduling_config?: unknown
  tags?: string[]
  category?: string | null
  template_source?: string | null
  metadata?: unknown
}

export type UpdateAutomationRequest = Partial<
  Pick<
    CreateAutomationRequest,
    | 'title'
    | 'description'
    | 'assignee_agent_id'
    | 'priority'
    | 'project_id'
    | 'status'
    | 'concurrency_policy'
    | 'system_prompt'
    | 'input_schema'
    | 'context_sources'
    | 'output_config'
    | 'execution_config'
    | 'notification_config'
    | 'scheduling_config'
    | 'tags'
    | 'category'
    | 'template_source'
    | 'metadata'
  >
>

export type CreateAutomationTriggerRequest = {
  kind?: 'schedule'
  label?: string | null
  enabled?: boolean
  cron_expression: string
  timezone: string
}

export type UpdateAutomationTriggerRequest = {
  label?: string | null
  enabled?: boolean
  cron_expression?: string
  timezone?: string
}

/**
 * Sends an automations request and parses the envelope and its value with
 * the shared contract. A response that does not match is an error, not data.
 */
async function requestAutomation<T extends z.ZodType>(
  path: string,
  schema: T,
  init?: RequestInit,
): Promise<z.infer<T>> {
  const payload = await getApiTransport().request<unknown>(path, init)
  const envelope = automationEnvelopeSchema.safeParse(payload)
  if (envelope.success && !envelope.data.ok) {
    throw new ApiError({
      message: envelope.data.error.message,
      status: 400,
      statusText: envelope.data.error.code ?? 'Automation Error',
    })
  }
  const value =
    envelope.success && envelope.data.ok
      ? schema.safeParse(envelope.data.value)
      : null
  if (!value?.success) {
    throw new ApiError({
      message: 'The server sent a workflow response Garden could not read.',
      status: 502,
      statusText: 'Invalid Automation Response',
    })
  }
  return value.data
}

export async function listAutomations(params?: {
  status?: AutomationStatus
  limit?: number
  offset?: number
}): Promise<AutomationListResponse> {
  const search = new URLSearchParams()
  if (params?.status) search.set('status', params.status)
  if (params?.limit !== undefined) search.set('limit', String(params.limit))
  if (params?.offset !== undefined) search.set('offset', String(params.offset))
  const suffix = search.size > 0 ? `?${search}` : ''
  return requestAutomation(
    `/api/automations${suffix}`,
    automationListResponseSchema,
  )
}

export async function getAutomation(
  id: string,
): Promise<AutomationDetailResponse> {
  return requestAutomation(
    `/api/automations/${id}`,
    automationDetailResponseSchema,
  )
}

export async function createAutomation(
  data: CreateAutomationRequest,
): Promise<{ automation: Automation; trigger: AutomationTrigger | null }> {
  return requestAutomation('/api/automations', createAutomationResponseSchema, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function updateAutomation(
  id: string,
  data: UpdateAutomationRequest,
): Promise<Automation> {
  return requestAutomation(`/api/automations/${id}`, automationSchema, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function deleteAutomation(id: string): Promise<Automation> {
  return requestAutomation(`/api/automations/${id}`, automationSchema, {
    method: 'DELETE',
  })
}

export async function triggerAutomation(id: string): Promise<AutomationRun> {
  return requestAutomation(
    `/api/automations/${id}/trigger`,
    automationRunSchema,
    {
      method: 'POST',
      body: JSON.stringify({ source: 'manual' }),
    },
  )
}

export async function listAutomationRuns(
  id: string,
  options?: { debug?: boolean },
): Promise<AutomationRun[]> {
  const search = new URLSearchParams()
  if (options?.debug) search.set('debug', 'true')
  const suffix = search.size > 0 ? `?${search}` : ''
  return requestAutomation(
    `/api/automations/${id}/runs${suffix}`,
    automationRunListSchema,
  )
}

export async function getAutomationRun(
  automationId: string,
  runId: string,
): Promise<AutomationRunDetailResponse> {
  return requestAutomation(
    `/api/automations/${automationId}/runs/${runId}`,
    automationRunDetailResponseSchema,
  )
}

export async function createAutomationTrigger(
  automationId: string,
  data: CreateAutomationTriggerRequest,
): Promise<AutomationTrigger> {
  return requestAutomation(
    `/api/automations/${automationId}/triggers`,
    automationTriggerSchema,
    {
      method: 'POST',
      body: JSON.stringify(data),
    },
  )
}

export async function updateAutomationTrigger(
  automationId: string,
  triggerId: string,
  data: UpdateAutomationTriggerRequest,
): Promise<AutomationTrigger> {
  return requestAutomation(
    `/api/automations/${automationId}/triggers/${triggerId}`,
    automationTriggerSchema,
    {
      method: 'PATCH',
      body: JSON.stringify(data),
    },
  )
}

export async function deleteAutomationTrigger(
  automationId: string,
  triggerId: string,
): Promise<AutomationTrigger> {
  return requestAutomation(
    `/api/automations/${automationId}/triggers/${triggerId}`,
    automationTriggerSchema,
    {
      method: 'DELETE',
    },
  )
}
