import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { automationErr, automationOk } from '@/lib/server/automations'
import { createAutomation } from '@/lib/server/automations/create-service'
import { automationServiceResponse } from '@/lib/server/automations/http'
import { listAutomations } from '@/lib/server/automations/list-service'
import { requireWorkspaceContext } from '@/lib/server/control-plane'
import {
  requireWorkspacePermission,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import { capturePostHogEvent } from '@/lib/posthog-server'
import { appEnv } from '@/lib/server/env'
import {
  automationsListSearchSchema,
  createAutomationBodySchema,
  parseJsonBody,
  parseSearchParams,
} from '@/lib/server/validation/automations'

/**
 * `/api/automations` list/create. Auth + Zod + permission here; SQL and
 * schedule install live in automations services / queries.
 * See `docs/decisions/2026-11-09-api-layering.md`.
 */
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

        const result = await listAutomations(await appContext.db(), {
          workspaceId: workspaceContext.workspaceId,
          status: searchResult.value.status,
          limit: searchResult.value.limit,
          offset: searchResult.value.offset,
        })
        return automationServiceResponse(result)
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

        const createResult = await createAutomation({
          db: await appContext.db(),
          env: appEnv,
          workspaceId: workspaceContext.workspaceId,
          actorId: workspaceContext.session.user.id,
          body: bodyResult.value,
        })
        if (createResult.isOk()) {
          capturePostHogEvent(appContext, {
            distinctId: workspaceContext.session.user.id,
            event: GARDEN_ANALYTICS_EVENTS.automationCreated,
            workspaceId: workspaceContext.workspaceId,
            properties: {
              automation_id: createResult.value.automation.id,
              automation_title: bodyResult.value.title,
              status: createResult.value.automation.status,
              has_trigger: !!createResult.value.trigger,
              trigger_kind: createResult.value.trigger
                ? 'schedule'
                : null,
            },
          })
        }
        return automationServiceResponse(createResult, 201)
      },
    },
  },
})
