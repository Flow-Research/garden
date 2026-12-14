import { Result, type Result as ResultValue } from 'better-result'
import type { z } from 'zod'
import {
  AutomationApiError,
  installScheduleTrigger,
  nextRunFromCron,
  toAutomation,
  toAutomationTrigger,
  writeWithScheduleSync,
} from '@/lib/server/automations'
import type { Db } from '@/lib/server/db'
import type { AppEnv } from '@/lib/server/env'
import {
  findActiveAgentInWorkspace,
  insertAutomation,
  insertAutomationTrigger,
} from '@/lib/server/queries/automations'
import type { createAutomationBodySchema } from '@/lib/server/validation/automations'
import { isWorkspaceProject } from '@/lib/server/workspace-refs'
import { automationDbError, mapAutomationWriteCause } from './write-error'

export type CreateAutomationBody = z.infer<typeof createAutomationBodySchema>

export type CreateAutomationResult = {
  automation: ReturnType<typeof toAutomation>
  trigger: ReturnType<typeof toAutomationTrigger> | null
}

/** Creates an automation and optional schedule trigger with DO install. */
export async function createAutomation(input: {
  db: Db
  env: AppEnv
  workspaceId: string
  actorId: string
  body: CreateAutomationBody
}): Promise<ResultValue<CreateAutomationResult, AutomationApiError>> {
  const { body } = input
  if (body.concurrency_policy === 'queue') {
    return Result.err(
      new AutomationApiError({
        code: 'unsupported_policy',
        message: 'Automation queue concurrency is not implemented',
      }),
    )
  }

  const agentResult = await Result.tryPromise({
    try: async () =>
      await findActiveAgentInWorkspace(input.db, {
        workspaceId: input.workspaceId,
        agentId: body.assignee_agent_id,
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

  const triggerInput = body.trigger
  const automationStatus = body.status ?? 'active'
  const triggerEnabled = triggerInput?.enabled ?? true
  const nextRunResult =
    triggerInput && automationStatus === 'active' && triggerEnabled
      ? nextRunFromCron({
          cronExpression: triggerInput.cron_expression,
          timezone: triggerInput.timezone,
          from: new Date(),
        })
      : null
  if (nextRunResult?.isErr()) return Result.err(nextRunResult.error)

  const projectId = body.project_id
  if (projectId) {
    const projectResult = await Result.tryPromise({
      try: async () =>
        await isWorkspaceProject(input.db, input.workspaceId, projectId),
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

  const automationId = crypto.randomUUID()
  const triggerId = triggerInput ? crypto.randomUUID() : null

  const writeAttempt = await Result.tryPromise({
    try: () =>
      writeWithScheduleSync(
        input.db,
        async (tx) => {
          const automationRow = await insertAutomation(tx, {
            id: automationId,
            workspaceId: input.workspaceId,
            projectId: body.project_id ?? null,
            title: body.title,
            description: body.description ?? null,
            assigneeAgentId: body.assignee_agent_id,
            priority: body.priority ?? 'medium',
            status: automationStatus,
            concurrencyPolicy: body.concurrency_policy ?? 'skip',
            createdBy: input.actorId,
            systemPrompt: body.system_prompt ?? null,
            inputSchema: body.input_schema ?? null,
            contextSources: body.context_sources ?? null,
            outputConfig: body.output_config ?? null,
            executionConfig: body.execution_config ?? null,
            notificationConfig: body.notification_config ?? null,
            schedulingConfig: body.scheduling_config ?? null,
            tags: body.tags ?? [],
            category: body.category ?? null,
            templateSource: body.template_source ?? null,
            metadata: body.metadata ?? null,
          })
          if (!triggerInput || !triggerId) return [automationRow, null] as const

          const triggerRow = await insertAutomationTrigger(tx, {
            id: triggerId,
            automationId,
            kind: 'schedule',
            label: triggerInput.label ?? null,
            enabled: triggerEnabled,
            cronExpression: triggerInput.cron_expression,
            timezone: triggerInput.timezone,
          })
          return [automationRow, triggerRow] as const
        },
        async ([automation, trigger]) =>
          trigger
            ? await installScheduleTrigger({
                env: input.env,
                automation,
                trigger,
                nextRunAt: nextRunResult?.isOk()
                  ? nextRunResult.value
                  : undefined,
              })
            : Result.ok(),
      ),
    catch: (cause) => mapAutomationWriteCause(cause),
  })
  if (writeAttempt.isErr()) return Result.err(writeAttempt.error)

  const writeResult = writeAttempt.value
  if (writeResult.isErr()) return Result.err(writeResult.error)
  const [automation, trigger] = writeResult.value

  return Result.ok({
    automation: toAutomation(automation),
    trigger: trigger ? toAutomationTrigger(trigger) : null,
  })
}
