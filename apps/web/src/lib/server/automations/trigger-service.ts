import { Result, type Result as ResultValue } from 'better-result'
import type { z } from 'zod'
import {
  AutomationApiError,
  installScheduleTrigger,
  nextRunFromCron,
  toAutomationTrigger,
  uninstallScheduleTrigger,
  writeWithScheduleSync,
} from '@/lib/server/automations'
import { schema, type Db } from '@/lib/server/db'
import type { AppEnv } from '@/lib/server/env'
import {
  deleteAutomationTriggerById,
  getAutomationTriggerById,
  insertAutomationTrigger,
  listAutomationTriggersByAutomationId,
  updateAutomationTriggerById,
} from '@/lib/server/queries/automations'
import type {
  createAutomationTriggerBodySchema,
  updateAutomationTriggerBodySchema,
} from '@/lib/server/validation/automations'
import type { AutomationRecord } from './load-service'

export type CreateTriggerBody = z.infer<typeof createAutomationTriggerBodySchema>
export type UpdateTriggerBody = z.infer<typeof updateAutomationTriggerBodySchema>

/** Lists triggers for an automation. */
export async function listAutomationTriggersForAutomation(
  db: Db,
  automationId: string,
): Promise<
  ResultValue<Array<ReturnType<typeof toAutomationTrigger>>, AutomationApiError>
> {
  return Result.tryPromise({
    try: async () => {
      const rows = await listAutomationTriggersByAutomationId(db, automationId)
      return rows.map(toAutomationTrigger)
    },
    catch: (cause) =>
      new AutomationApiError({
        code: 'db_error',
        message: `list automation triggers failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  })
}

/** Creates a schedule trigger and installs its Durable Object alarm. */
export async function createAutomationTrigger(input: {
  db: Db
  env: AppEnv
  automation: AutomationRecord
  body: CreateTriggerBody
}): Promise<
  ResultValue<ReturnType<typeof toAutomationTrigger>, AutomationApiError>
> {
  const { body, automation } = input
  const enabled = body.enabled ?? true
  const nextRunResult =
    automation.status === 'active' && enabled
      ? nextRunFromCron({
          cronExpression: body.cron_expression,
          timezone: body.timezone,
          from: new Date(),
        })
      : null
  if (nextRunResult?.isErr()) return Result.err(nextRunResult.error)

  const writeResult = await writeWithScheduleSync(
    input.db,
    async (tx) =>
      await insertAutomationTrigger(tx, {
        id: crypto.randomUUID(),
        automationId: automation.id,
        kind: 'schedule',
        enabled,
        label: body.label ?? null,
        cronExpression: body.cron_expression,
        timezone: body.timezone,
      }),
    async (trigger) =>
      await installScheduleTrigger({
        env: input.env,
        automation,
        trigger,
        nextRunAt: nextRunResult?.isOk() ? nextRunResult.value : undefined,
      }),
  )
  if (writeResult.isErr()) return Result.err(writeResult.error)
  return Result.ok(toAutomationTrigger(writeResult.value))
}

/** Updates a schedule trigger and reinstalls its Durable Object alarm. */
export async function updateAutomationTrigger(input: {
  db: Db
  env: AppEnv
  automation: AutomationRecord
  triggerId: string
  body: UpdateTriggerBody
}): Promise<
  ResultValue<ReturnType<typeof toAutomationTrigger>, AutomationApiError>
> {
  const existing = await getAutomationTriggerById(input.db, {
    triggerId: input.triggerId,
    automationId: input.automation.id,
  })
  if (!existing) {
    return Result.err(
      new AutomationApiError({
        code: 'automation_not_found',
        message: 'Automation trigger not found',
      }),
    )
  }
  if (existing.kind !== 'schedule') {
    return Result.err(
      new AutomationApiError({
        code: 'invalid_config',
        message: 'Only schedule triggers are implemented',
      }),
    )
  }

  const body = input.body
  const nextEnabled = body.enabled ?? existing.enabled
  const nextCron = body.cron_expression ?? existing.cronExpression
  const nextTimezone = body.timezone ?? existing.timezone
  if (!nextCron || !nextTimezone) {
    return Result.err(
      new AutomationApiError({
        code: 'invalid_config',
        message: 'Schedule trigger requires cron_expression and timezone',
      }),
    )
  }

  const nextRunResult =
    input.automation.status === 'active' && nextEnabled
      ? nextRunFromCron({
          cronExpression: nextCron,
          timezone: nextTimezone,
          from: new Date(),
        })
      : null
  if (nextRunResult?.isErr()) return Result.err(nextRunResult.error)

  const values: Partial<typeof schema.automationTrigger.$inferInsert> = {
    enabled: nextEnabled,
    cronExpression: nextCron,
    timezone: nextTimezone,
    updatedAt: new Date(),
  }
  if (Object.prototype.hasOwnProperty.call(body, 'label')) {
    values.label = body.label ?? null
  }

  const writeResult = await writeWithScheduleSync(
    input.db,
    async (tx) =>
      await updateAutomationTriggerById(tx, {
        triggerId: existing.id,
        values,
      }),
    async (updated) =>
      updated
        ? await installScheduleTrigger({
            env: input.env,
            automation: input.automation,
            trigger: updated,
            nextRunAt: nextRunResult?.isOk()
              ? nextRunResult.value
              : undefined,
          })
        : Result.ok(),
  )
  if (writeResult.isErr()) return Result.err(writeResult.error)
  if (!writeResult.value) {
    return Result.err(
      new AutomationApiError({
        code: 'automation_not_found',
        message: 'Automation trigger not found',
      }),
    )
  }
  return Result.ok(toAutomationTrigger(writeResult.value))
}

/** Deletes a trigger row then uninstalls its Durable Object alarm. */
export async function deleteAutomationTrigger(input: {
  db: Db
  env: AppEnv
  automation: AutomationRecord
  triggerId: string
}): Promise<
  ResultValue<ReturnType<typeof toAutomationTrigger>, AutomationApiError>
> {
  const trigger = await deleteAutomationTriggerById(input.db, {
    triggerId: input.triggerId,
    automationId: input.automation.id,
  })
  if (!trigger) {
    return Result.err(
      new AutomationApiError({
        code: 'automation_not_found',
        message: 'Automation trigger not found',
      }),
    )
  }

  const uninstallResult = await uninstallScheduleTrigger(input.env, trigger.id)
  if (uninstallResult.isErr()) return Result.err(uninstallResult.error)
  return Result.ok(toAutomationTrigger(trigger))
}
