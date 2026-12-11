import { Result, type Result as ResultValue } from 'better-result'
import type { z } from 'zod'
import {
  AutomationApiError,
  syncAutomationSchedules,
  toAutomation,
  uninstallAutomationSchedules,
  writeWithScheduleSync,
} from '@/lib/server/automations'
import { schema, type Db } from '@/lib/server/db'
import type { AppEnv } from '@/lib/server/env'
import {
  archiveAutomationById,
  findActiveAgentInWorkspace,
  updateAutomationById,
} from '@/lib/server/queries/automations'
import type { updateAutomationBodySchema } from '@/lib/server/validation/automations'
import { isWorkspaceProject } from '@/lib/server/workspace-refs'
import type { AutomationRecord } from './load-service'
import { automationDbError, mapAutomationWriteCause } from './write-error'

export type UpdateAutomationBody = z.infer<typeof updateAutomationBodySchema>

function buildUpdateValues(
  body: UpdateAutomationBody,
  actorId: string,
): Partial<typeof schema.automation.$inferInsert> | null {
  const values: Partial<typeof schema.automation.$inferInsert> = {}
  if (typeof body.title === 'string') values.title = body.title
  if (Object.prototype.hasOwnProperty.call(body, 'description')) {
    values.description = body.description ?? null
  }
  if (body.assignee_agent_id) values.assigneeAgentId = body.assignee_agent_id
  if (body.priority) values.priority = body.priority
  if (Object.prototype.hasOwnProperty.call(body, 'project_id')) {
    values.projectId = body.project_id ?? null
  }
  if (body.status) values.status = body.status
  if (body.concurrency_policy) {
    values.concurrencyPolicy = body.concurrency_policy
  }
  if (Object.prototype.hasOwnProperty.call(body, 'system_prompt')) {
    values.systemPrompt = body.system_prompt ?? null
  }
  if (Object.prototype.hasOwnProperty.call(body, 'input_schema')) {
    values.inputSchema = body.input_schema ?? null
  }
  if (Object.prototype.hasOwnProperty.call(body, 'context_sources')) {
    values.contextSources = body.context_sources ?? null
  }
  if (Object.prototype.hasOwnProperty.call(body, 'output_config')) {
    values.outputConfig = body.output_config ?? null
  }
  if (Object.prototype.hasOwnProperty.call(body, 'execution_config')) {
    values.executionConfig = body.execution_config ?? null
  }
  if (Object.prototype.hasOwnProperty.call(body, 'notification_config')) {
    values.notificationConfig = body.notification_config ?? null
  }
  if (Object.prototype.hasOwnProperty.call(body, 'scheduling_config')) {
    values.schedulingConfig = body.scheduling_config ?? null
  }
  if (body.tags) values.tags = body.tags
  if (Object.prototype.hasOwnProperty.call(body, 'category')) {
    values.category = body.category ?? null
  }
  if (Object.prototype.hasOwnProperty.call(body, 'template_source')) {
    values.templateSource = body.template_source ?? null
  }
  if (Object.prototype.hasOwnProperty.call(body, 'metadata')) {
    values.metadata = body.metadata ?? null
  }
  if (Object.keys(values).length === 0) return null
  values.updatedAt = new Date()
  values.updatedBy = actorId
  return values
}

/** Updates an automation and resyncs or uninstalls schedule triggers. */
export async function updateAutomation(input: {
  db: Db
  env: AppEnv
  automation: AutomationRecord
  actorId: string
  body: UpdateAutomationBody
}): Promise<ResultValue<ReturnType<typeof toAutomation>, AutomationApiError>> {
  const { body, automation } = input
  if (body.concurrency_policy === 'queue') {
    return Result.err(
      new AutomationApiError({
        code: 'unsupported_policy',
        message: 'Automation queue concurrency is not implemented',
      }),
    )
  }

  const assigneeAgentId = body.assignee_agent_id
  if (assigneeAgentId) {
    const agentResult = await Result.tryPromise({
      try: async () =>
        await findActiveAgentInWorkspace(input.db, {
          workspaceId: automation.workspaceId,
          agentId: assigneeAgentId,
        }),
      catch: (cause) =>
        automationDbError(cause, 'Failed to load automation agent'),
    })
    if (agentResult.isErr()) return Result.err(agentResult.error)
    if (!agentResult.value) {
      return Result.err(
        new AutomationApiError({
          code: 'agent_not_found',
          message: 'Agent not found.',
        }),
      )
    }
  }

  const values = buildUpdateValues(body, input.actorId)
  if (!values) {
    return Result.err(
      new AutomationApiError({
        code: 'invalid_config',
        message: 'No valid automation changes submitted',
      }),
    )
  }

  const projectId = body.project_id
  if (projectId) {
    const projectResult = await Result.tryPromise({
      try: async () =>
        await isWorkspaceProject(input.db, automation.workspaceId, projectId),
      catch: (cause) =>
        automationDbError(cause, 'Failed to validate automation project'),
    })
    if (projectResult.isErr()) return Result.err(projectResult.error)
    if (!projectResult.value) {
      return Result.err(
        new AutomationApiError({
          code: 'invalid_config',
          message: 'Project not found in this workspace',
        }),
      )
    }
  }

  const writeAttempt = await Result.tryPromise({
    try: () =>
      writeWithScheduleSync(
        input.db,
        async (tx) =>
          await updateAutomationById(tx, {
            automationId: automation.id,
            values,
          }),
        async (updated) => {
          if (!updated) return Result.ok()
          return updated.status === 'active'
            ? await syncAutomationSchedules(input.env, updated)
            : await uninstallAutomationSchedules(input.env, updated.id)
        },
      ),
    catch: (cause) => mapAutomationWriteCause(cause),
  })
  if (writeAttempt.isErr()) return Result.err(writeAttempt.error)

  const writeResult = writeAttempt.value
  if (writeResult.isErr()) return Result.err(writeResult.error)
  if (!writeResult.value) {
    return Result.err(
      new AutomationApiError({
        code: 'automation_not_found',
        message: 'Automation not found',
      }),
    )
  }
  return Result.ok(toAutomation(writeResult.value))
}

/** Archives an automation and uninstalls its schedule triggers. */
export async function archiveAutomation(input: {
  db: Db
  env: AppEnv
  automation: AutomationRecord
}): Promise<ResultValue<ReturnType<typeof toAutomation>, AutomationApiError>> {
  const writeAttempt = await Result.tryPromise({
    try: () =>
      writeWithScheduleSync(
        input.db,
        async (tx) => await archiveAutomationById(tx, input.automation.id),
        async (updated) =>
          updated
            ? await uninstallAutomationSchedules(input.env, input.automation.id)
            : Result.ok(),
      ),
    catch: (cause) => mapAutomationWriteCause(cause),
  })
  if (writeAttempt.isErr()) return Result.err(writeAttempt.error)

  const writeResult = writeAttempt.value
  if (writeResult.isErr()) return Result.err(writeResult.error)
  if (!writeResult.value) {
    return Result.err(
      new AutomationApiError({
        code: 'automation_not_found',
        message: 'Automation not found',
      }),
    )
  }
  return Result.ok(toAutomation(writeResult.value))
}
