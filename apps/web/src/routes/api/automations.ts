import { and, desc, eq, ne } from 'drizzle-orm'
import { Result } from 'better-result'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  isProjectReferenceError,
  isWorkspaceProject,
} from '@/lib/server/workspace-refs'
import { requireReturnedRow, schema } from '@/lib/server/db'
import { appEnv } from '@/lib/server/env'
import {
  AutomationApiError,
  automationErr,
  automationOk,
  ensureAgentInWorkspace,
  installScheduleTrigger,
  nextRunFromCron,
  toAutomation,
  toAutomationListItem,
  toAutomationTrigger,
  writeWithScheduleSync,
} from '@/lib/server/automations'
import { requireWorkspaceContext } from '@/lib/server/control-plane'
import {
  requireWorkspacePermission,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import { capturePostHogEvent } from '@/lib/posthog-server'
import { createGardenLogger } from '@garden/observability/logger'
import {
  automationsListSearchSchema,
  createAutomationBodySchema,
  parseJsonBody,
  parseSearchParams,
} from '@/lib/server/validation/automations'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'automations-api',
})

export const Route = createFileRoute('/api/automations')({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const workspaceContext = await requireWorkspaceContext(appContext, {
          missingWorkspaceResponse: () => automationOk({ automations: [] }),
        })
        if (workspaceContext instanceof Response) return workspaceContext

        const searchResult = parseSearchParams(
          request,
          automationsListSearchSchema,
          'Invalid automation query',
        )
        if (searchResult.isErr())
          return automationErr(searchResult.error.message)

        const db = await appContext.db()
        const conditions = [
          eq(schema.automation.workspaceId, workspaceContext.workspaceId),
        ]
        if (searchResult.value.status) {
          conditions.push(
            eq(schema.automation.status, searchResult.value.status),
          )
        } else {
          conditions.push(ne(schema.automation.status, 'archived'))
        }
        const whereClause = and(...conditions)
        const rows = await db
          .select({
            id: schema.automation.id,
            title: schema.automation.title,
            assigneeAgentId: schema.automation.assigneeAgentId,
            assigneeAgentName: schema.agent.name,
            status: schema.automation.status,
            lastRunAt: schema.automation.lastRunAt,
          })
          .from(schema.automation)
          .innerJoin(
            schema.agent,
            eq(schema.agent.id, schema.automation.assigneeAgentId),
          )
          .where(whereClause)
          .orderBy(desc(schema.automation.updatedAt))
          .limit(searchResult.value.limit ?? 50)
          .offset(searchResult.value.offset ?? 0)

        return automationOk({
          automations: rows.map(toAutomationListItem),
        })
      },
      POST: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const workspaceContext = await requireWorkspaceContext(appContext)
        if (workspaceContext instanceof Response) return workspaceContext
        const permission = await requireWorkspacePermission({
          appContext,
          request,
          workspaceId: workspaceContext.workspaceId,
          permissions: workspacePermissions.automationManage,
        })
        if (permission) return permission

        const bodyResult = await parseJsonBody(
          request,
          createAutomationBodySchema,
          'Invalid automation payload',
        )
        if (bodyResult.isErr()) return automationErr(bodyResult.error.message)
        const body = bodyResult.value
        if (body.concurrency_policy === 'queue') {
          return automationErr(
            'Automation queue concurrency is not implemented',
          )
        }

        const agentResult = await ensureAgentInWorkspace({
          env: appEnv,
          workspaceId: workspaceContext.workspaceId,
          agentId: body.assignee_agent_id,
        })
        if (agentResult.isErr()) return automationErr(agentResult.error)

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
        if (nextRunResult?.isErr()) return automationErr(nextRunResult.error)

        const automationId = crypto.randomUUID()
        const triggerId = triggerInput ? crypto.randomUUID() : null
        const db = await appContext.db()
        if (
          body.project_id &&
          !(await isWorkspaceProject(
            db,
            workspaceContext.workspaceId,
            body.project_id,
          ))
        ) {
          return automationErr('Project not found in this workspace')
        }
        const writeAttempt = await Result.tryPromise({
          try: () =>
            writeWithScheduleSync(
              db,
              async (tx) => {
                const automationRow = requireReturnedRow(
                  await tx
                    .insert(schema.automation)
                    .values({
                      id: automationId,
                      workspaceId: workspaceContext.workspaceId,
                      projectId: body.project_id ?? null,
                      title: body.title,
                      description: body.description ?? null,
                      assigneeAgentId: body.assignee_agent_id,
                      priority: body.priority ?? 'medium',
                      status: automationStatus,
                      concurrencyPolicy: body.concurrency_policy ?? 'skip',
                      createdBy: workspaceContext.session.user.id,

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
                    .returning(),
                  'automation',
                )
                if (!triggerInput || !triggerId)
                  return [automationRow, null] as const

                const triggerRow = requireReturnedRow(
                  await tx
                    .insert(schema.automationTrigger)
                    .values({
                      id: triggerId,
                      automationId,
                      kind: 'schedule',
                      label: triggerInput.label ?? null,
                      enabled: triggerEnabled,
                      cronExpression: triggerInput.cron_expression,
                      timezone: triggerInput.timezone,
                    })
                    .returning(),
                  'automation trigger',
                )
                return [automationRow, triggerRow] as const
              },
              async ([automation, trigger]) =>
                trigger
                  ? await installScheduleTrigger({
                      env: appEnv,
                      automation,
                      trigger,
                      nextRunAt: nextRunResult?.isOk()
                        ? nextRunResult.value
                        : undefined,
                    })
                  : Result.ok(),
            ),
          catch: (cause) => cause,
        })
        if (writeAttempt.isErr()) {
          if (isProjectReferenceError(writeAttempt.error))
            return automationErr('Project not found in this workspace')
          logger.error('automation.create.write_failed', {
            errorType:
              writeAttempt.error instanceof Error
                ? writeAttempt.error.name
                : typeof writeAttempt.error,
          })
          return automationErr(
            new AutomationApiError({
              code: 'db_error',
              message: 'Automation write failed',
              cause: writeAttempt.error,
            }),
            500,
          )
        }
        const writeResult = writeAttempt.value
        if (writeResult.isErr()) return automationErr(writeResult.error)
        const [automation, trigger] = writeResult.value

        capturePostHogEvent(appContext, {
          distinctId: workspaceContext.session.user.id,
          event: GARDEN_ANALYTICS_EVENTS.automationCreated,
          workspaceId: workspaceContext.workspaceId,
          properties: {
            automation_id: automation.id,
            automation_title: body.title,
            status: automation.status,
            has_trigger: !!trigger,
            trigger_kind: trigger ? 'schedule' : null,
          },
        })
        return automationOk(
          {
            automation: toAutomation(automation),
            trigger: trigger ? toAutomationTrigger(trigger) : null,
          },
          201,
        )
      },
    },
  },
})
