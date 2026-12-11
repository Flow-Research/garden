import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { automationErr } from '@/lib/server/automations'
import { automationServiceResponse } from '@/lib/server/automations/http'
import { loadAutomation } from '@/lib/server/automations/load-service'
import {
  createAutomationTrigger,
  listAutomationTriggersForAutomation,
} from '@/lib/server/automations/trigger-service'
import { notFound, requireWorkspaceAccess } from '@/lib/server/control-plane'
import { appEnv } from '@/lib/server/env'
import {
  requireWorkspaceMember,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import {
  createAutomationTriggerBodySchema,
  parseJsonBody,
} from '@/lib/server/validation/automations'

/**
 * `/api/automations/$id/triggers` list/create. Auth + Zod here; SQL and
 * schedule install in automations services / queries.
 */
export const Route = createFileRoute('/api/automations/$id/triggers')({
  server: {
    handlers: {
      GET: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const db = await appContext.db()
        const loaded = await loadAutomation(db, params.id)
        if (loaded.isErr()) return automationServiceResponse(loaded)
        if (!loaded.value) return notFound('Automation not found')

        const access = await requireWorkspaceAccess(
          request,
          loaded.value.workspaceId,
        )
        if (access instanceof Response) return access

        const result = await listAutomationTriggersForAutomation(
          db,
          loaded.value.id,
        )
        return automationServiceResponse(result)
      },
      POST: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const db = await appContext.db()
        const loaded = await loadAutomation(db, params.id)
        if (loaded.isErr()) return automationServiceResponse(loaded)
        if (!loaded.value) return notFound('Automation not found')

        const access = await requireWorkspaceMember(
          appContext,
          loaded.value.workspaceId,
          workspacePermissions.automationManage,
        )
        if (access instanceof Response) return access

        const bodyResult = await parseJsonBody(
          request,
          createAutomationTriggerBodySchema,
          'Invalid automation trigger payload',
        )
        if (bodyResult.isErr()) return automationErr(bodyResult.error.message)

        const result = await createAutomationTrigger({
          db,
          env: appEnv,
          automation: loaded.value,
          body: bodyResult.value,
        })
        return automationServiceResponse(result, 201)
      },
    },
  },
})
