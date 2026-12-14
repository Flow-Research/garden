import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { automationErr } from '@/lib/server/automations'
import { automationServiceResponse } from '@/lib/server/automations/http'
import { loadAutomation } from '@/lib/server/automations/load-service'
import {
  deleteAutomationTrigger,
  updateAutomationTrigger,
} from '@/lib/server/automations/trigger-service'
import { notFound } from '@/lib/server/control-plane'
import { appEnv } from '@/lib/server/env'
import {
  requireWorkspaceMember,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import {
  parseJsonBody,
  updateAutomationTriggerBodySchema,
} from '@/lib/server/validation/automations'

/**
 * `/api/automations/$id/triggers/$triggerId` update/delete. Auth + Zod here;
 * SQL and schedule install/uninstall in automations services / queries.
 */
export const Route = createFileRoute(
  '/api/automations/$id/triggers/$triggerId',
)({
  server: {
    handlers: {
      PATCH: async ({ context, request, params }) => {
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
          updateAutomationTriggerBodySchema,
          'Invalid automation trigger payload',
        )
        if (bodyResult.isErr()) return automationErr(bodyResult.error.message)

        const result = await updateAutomationTrigger({
          db,
          env: appEnv,
          automation: loaded.value,
          triggerId: params.triggerId,
          body: bodyResult.value,
        })
        return automationServiceResponse(result)
      },
      DELETE: async ({ context, params }) => {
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

        const result = await deleteAutomationTrigger({
          db,
          env: appEnv,
          automation: loaded.value,
          triggerId: params.triggerId,
        })
        return automationServiceResponse(result)
      },
    },
  },
})
